import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: hash-mismatch refuses complete before upstream; Outcome failure class (#169).
 * Catches: 422 + integrity.hash_mismatch tied to Intent; no oxen complete; admin notify.
 * Misses: production oxen QUERY unread→post-complete path.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const {
  HASH_MISMATCH_FAILURE_CLASS,
  initUploadHashMismatchAlert,
} = await import('../../src/packages/audit/lib/uploadHashMismatch.js')
const {
  createMemoryUploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')
const { useUploadBlobReader } = await import('../../src/packages/audit/lib/uploadSha256.js')

const writer = iso.person('hash-mismatch-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'mmns', 'none')).ok, true)
await setRepoCollaborator('mmns', 'r', writer, 'write')

const FILE = new Uint8Array([1, 2, 3, 4])
const CLAIM = createHash('sha256').update(FILE).digest('hex')
const WRONG = new Uint8Array([9, 9, 9, 9])
const WRONG_DIGEST = createHash('sha256').update(WRONG).digest('hex')
const UPLOAD = 'vhashmismatch1'
const CREATE = `/api/repos/mmns/r/versions/${UPLOAD}/create`
const CHUNK = `/api/repos/mmns/r/versions/${UPLOAD}/chunks?offset=0`
const COMPLETE = `/api/repos/mmns/r/versions/${UPLOAD}/complete`

let restoreUpstream: () => void = () => {}
let upstreamHits: string[] = []
let notified: unknown[] = []

beforeEach(() => {
  upstreamHits = []
  notified = []
  useUploadIntentStore(createMemoryUploadIntentStore())
  useUploadBlobReader(async () => WRONG)
  initUploadHashMismatchAlert({
    listAdmins: async () => [{ iss: 'iss', sub: 'admin-mm' }],
    notify: async (event) => {
      notified.push(event)
    },
    now: () => Date.parse('2026-12-01T15:00:00.000Z'),
  })
  restoreUpstream = setUpstreamFetch(async (url, init) => {
    upstreamHits.push(`${init?.method ?? 'GET'} ${String(url)}`)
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
  useUploadBlobReader(async () => null)
  initUploadHashMismatchAlert({
    listAdmins: async () => [],
    notify: async () => {},
  })
})

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('upload hash-mismatch HTTP (#169)', () => {
  it('refuses complete before upstream; Outcome carries failure_class; admins notified', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)

    const createRes = await app.request(CREATE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ sha256: CLAIM, hash: UPLOAD, file_name: 'f.bin', size: FILE.length }),
    })
    assert.equal(createRes.status, 200, await createRes.text())

    const chunkRes = await app.request(CHUNK, {
      method: 'PUT',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'content-length': String(FILE.length),
      },
      body: FILE,
    })
    assert.equal(chunkRes.status, 200, await chunkRes.text())

    const hitsBeforeComplete = upstreamHits.length
    const completeRes = await app.request(COMPLETE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        files: [{ hash: UPLOAD, file_name: 'f.bin', num_chunks: 1 }],
      }),
    })
    const completeBody = await completeRes.json() as {
      status_message?: string
      error?: { code?: string }
    }
    assert.equal(completeRes.status, 422, JSON.stringify(completeBody))
    assert.equal(completeBody.status_message, 'hash_mismatch')
    assert.equal(completeBody.error?.code, 'sha256_mismatch')

    // No oxen complete — mismatch refuses before upstream finalize.
    const completeHits = upstreamHits
      .slice(hitsBeforeComplete)
      .filter((h) => h.includes('/complete'))
    assert.equal(completeHits.length, 0, JSON.stringify(upstreamHits))

    const events = (await listAllAuditEvents()).filter(
      (e) =>
        e.action === 'commit.upload' &&
        e.repo === 'r' &&
        e.detail?.upload_id === UPLOAD,
    )
    const intents = events.filter((e) => e.phase === 'intent')
    const outcomes = events.filter((e) => e.phase === 'outcome')
    assert.equal(intents.length, 1, JSON.stringify(events))
    assert.equal(outcomes.length, 1, JSON.stringify(events))
    assert.equal(outcomes[0]!.status, 422)
    assert.equal(outcomes[0]!.intent_id, intents[0]!.id)
    assert.equal(outcomes[0]!.detail?.failure_class, HASH_MISMATCH_FAILURE_CLASS)
    assert.equal(outcomes[0]!.detail?.sha256_ok, false)
    assert.equal(outcomes[0]!.detail?.sha256, WRONG_DIGEST)
    assert.equal(outcomes[0]!.detail?.sha256_claim, CLAIM)

    assert.equal(notified.length, 1)
    const note = notified[0] as { category: string; summary: string }
    assert.equal(note.category, 'security')
    assert.match(note.summary, /no override/i)
  })
})
