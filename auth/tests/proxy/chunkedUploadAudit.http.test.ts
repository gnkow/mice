import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: create→chunks→complete audit shape (#167).
 * Catches: Intent at create with upload_id; no events on chunk; Outcome linked at complete.
 * Misses: abandon TTL (see uploadAbandon.http.test); SHA-256 (see uploadSha256.http.test).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const {
  createMemoryUploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')

const writer = iso.person('chunk-audit-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'cupns', 'none')).ok, true)
await setRepoCollaborator('cupns', 'r', writer, 'write')

let restoreUpstream: () => void = () => {}
let upstreamHits = 0

beforeEach(() => {
  useUploadIntentStore(createMemoryUploadIntentStore())
  upstreamHits = 0
  restoreUpstream = setUpstreamFetch(async (_url, init) => {
    upstreamHits += 1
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
afterEach(() => restoreUpstream())

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

const UPLOAD = 'vdeadbeef'
const CREATE = `/api/repos/cupns/r/versions/${UPLOAD}/create`
const CHUNK = `/api/repos/cupns/r/versions/${UPLOAD}/chunks?offset=0`
const COMPLETE = `/api/repos/cupns/r/versions/${UPLOAD}/complete`

async function eventsForUpload() {
  const all = await listAllAuditEvents()
  return all.filter(
    (e) =>
      e.action === 'commit.upload' &&
      e.repo === 'r' &&
      e.detail?.upload_id === UPLOAD,
  )
}

describe('chunked upload Intent/Outcome HTTP (#167)', () => {
  it('create→chunks→complete: one Intent, no chunk events, Outcome linked to Intent', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)

    const createRes = await app.request(CREATE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ size: 3 }),
    })
    assert.equal(createRes.status, 200, await createRes.text())

    const afterCreate = await eventsForUpload()
    const intents = afterCreate.filter((e) => e.phase === 'intent')
    const outcomes = afterCreate.filter((e) => e.phase === 'outcome')
    assert.equal(intents.length, 1, JSON.stringify(afterCreate))
    assert.equal(outcomes.length, 0, 'create leaves Intent open')
    assert.equal(intents[0]!.detail?.upload_id, UPLOAD)
    const intentId = intents[0]!.id

    const beforeChunk = afterCreate.length
    const chunkRes = await app.request(CHUNK, {
      method: 'PUT',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'content-length': '3',
      },
      body: new Uint8Array([1, 2, 3]),
    })
    assert.equal(chunkRes.status, 200, await chunkRes.text())
    const afterChunk = await eventsForUpload()
    assert.equal(afterChunk.length, beforeChunk, 'chunk PUTs append no Intent/Outcome')
    assert.ok(upstreamHits >= 2)

    const completeRes = await app.request(COMPLETE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ num_chunks: 1 }),
    })
    assert.equal(completeRes.status, 200, await completeRes.text())

    const final = await eventsForUpload()
    const finalIntents = final.filter((e) => e.phase === 'intent')
    const finalOutcomes = final.filter((e) => e.phase === 'outcome')
    assert.equal(finalIntents.length, 1, JSON.stringify(final))
    assert.equal(finalOutcomes.length, 1, JSON.stringify(final))
    assert.equal(finalOutcomes[0]!.intent_id, intentId)
    assert.equal(finalOutcomes[0]!.detail?.upload_id, UPLOAD)
  })
})
