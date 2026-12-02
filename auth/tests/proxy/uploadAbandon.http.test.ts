import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { fakeClock, useClock } from '../../src/packages/shared/lib/clock.js'

/**
 * Seam: create remembers open Intent; TTL sweep abandons + cleans (#171).
 * Catches: abandoned Outcome linked to Intent; cleanup called; injectable time.
 * Misses: production oxen DELETE semantics beyond injected cleanup.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const {
  UPLOAD_ABANDONED_FAILURE_CLASS,
  sweepAbandonedUploads,
} = await import('../../src/packages/audit/lib/uploadAbandon.js')
const { appendOutcome } = await import('../../src/packages/audit/lib/auditAppend.js')
const {
  createMemoryUploadIntentStore,
  uploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')

const writer = iso.person('abandon-upload-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'abns', 'none')).ok, true)
await setRepoCollaborator('abns', 'r', writer, 'write')

const FILE = new Uint8Array([7, 7, 7])
const UPLOAD = 'vabandonhttp1'
const CREATE = `/api/repos/abns/r/versions/${UPLOAD}/create`

let restoreUpstream: () => void = () => {}
let restoreClock: () => void = () => {}
let cleaned: string[] = []
const clock = fakeClock(Date.parse('2026-12-02T09:00:00.000Z'))

beforeEach(() => {
  cleaned = []
  useUploadIntentStore(createMemoryUploadIntentStore())
  restoreClock = useClock(clock)
  clock.set(Date.parse('2026-12-02T09:00:00.000Z'))
  restoreUpstream = setUpstreamFetch(async (_url, init) => {
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
    }
    return new Response(JSON.stringify({ status: 'ok', status_message: 'resource_created' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
})
afterEach(() => {
  restoreUpstream()
  restoreClock()
})

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('upload abandon TTL HTTP (#171)', () => {
  it('create leaves Intent open; past-TTL sweep abandons and cleans chunks', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)

    const createRes = await app.request(CREATE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ hash: UPLOAD, file_name: 'f.bin', size: FILE.length }),
    })
    assert.equal(createRes.status, 200, await createRes.text())

    const afterCreate = (await listAllAuditEvents()).filter(
      (e) => e.action === 'commit.upload' && e.detail?.upload_id === UPLOAD,
    )
    const intents = afterCreate.filter((e) => e.phase === 'intent')
    assert.equal(intents.length, 1, JSON.stringify(afterCreate))
    assert.equal(afterCreate.filter((e) => e.phase === 'outcome').length, 0)

    clock.advance(60_000)
    const result = await sweepAbandonedUploads({
      store: uploadIntentStore(),
      now: () => clock.now(),
      ttlMs: 60_000,
      appendOutcome,
      cleanupChunks: async (ref) => {
        cleaned.push(`${ref.namespace}/${ref.repo}/${ref.uploadId}`)
        return 'cleaned'
      },
      systemActor: { sub: 'system', iss: 'mice', email: 'system@mice', name: 'Mice' },
    })
    assert.equal(result.abandoned, 1)
    assert.equal(result.cleaned, 1)
    assert.deepEqual(cleaned, [`abns/r/${UPLOAD}`])

    const final = (await listAllAuditEvents()).filter(
      (e) => e.action === 'commit.upload' && e.detail?.upload_id === UPLOAD,
    )
    const outcomes = final.filter((e) => e.phase === 'outcome')
    assert.equal(outcomes.length, 1, JSON.stringify(final))
    assert.equal(outcomes[0]!.status, 410)
    assert.equal(outcomes[0]!.intent_id, intents[0]!.id)
    assert.equal(outcomes[0]!.detail?.failure_class, UPLOAD_ABANDONED_FAILURE_CLASS)
    assert.equal(outcomes[0]!.detail?.chunks, 'cleaned')
    assert.equal(outcomes[0]!.via, 'system')
  })
})
