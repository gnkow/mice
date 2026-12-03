import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: POST …/versions/{id}/cancel closes open Intent (#189).
 * Catches: canceled Outcome + cleanup; Stop path is client-only (no cancel call).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const { UPLOAD_CANCELED_FAILURE_CLASS } = await import(
  '../../src/packages/audit/lib/uploadCancel.js'
)
const {
  createMemoryUploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')

const writer = iso.person('cancel-upload-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'cans', 'none')).ok, true)
await setRepoCollaborator('cans', 'r', writer, 'write')

const UPLOAD = 'vcancelhttp1'
const CREATE = `/api/repos/cans/r/versions/${UPLOAD}/create`
const CANCEL = `/api/repos/cans/r/versions/${UPLOAD}/cancel`

let restoreUpstream: () => void = () => {}
let deleted: string[] = []

beforeEach(() => {
  deleted = []
  useUploadIntentStore(createMemoryUploadIntentStore())
  restoreUpstream = setUpstreamFetch(async (url, init) => {
    const u = String(url)
    if (init?.method === 'DELETE' && u.includes('/versions/')) {
      deleted.push(u)
      return new Response(null, { status: 204 })
    }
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

describe('upload cancel HTTP (#189)', () => {
  it('cancel links canceled Outcome to create Intent and cleans chunks', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)

    const createRes = await app.request(CREATE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ hash: UPLOAD, file_name: 'f.bin', size: 3 }),
    })
    assert.equal(createRes.status, 200, await createRes.text())

    const afterCreate = (await listAllAuditEvents()).filter(
      (e) => e.action === 'commit.upload' && e.detail?.upload_id === UPLOAD,
    )
    const intents = afterCreate.filter((e) => e.phase === 'intent')
    assert.equal(intents.length, 1, JSON.stringify(afterCreate))

    const cancelRes = await app.request(CANCEL, {
      method: 'POST',
      headers,
    })
    const cancelBody = (await cancelRes.json()) as { chunks?: string }
    assert.equal(cancelRes.status, 200, JSON.stringify(cancelBody))
    assert.equal(cancelBody.chunks, 'cleaned')
    assert.equal(deleted.length, 1)

    const final = (await listAllAuditEvents()).filter(
      (e) => e.action === 'commit.upload' && e.detail?.upload_id === UPLOAD,
    )
    const outcomes = final.filter((e) => e.phase === 'outcome')
    assert.equal(outcomes.length, 1, JSON.stringify(final))
    assert.equal(outcomes[0]!.intent_id, intents[0]!.id)
    assert.equal(outcomes[0]!.detail?.failure_class, UPLOAD_CANCELED_FAILURE_CLASS)
    assert.equal(outcomes[0]!.status, 200)
  })

  it('cancel without an open Intent returns 404', async () => {
    const res = await appFor(writer).request(CANCEL, {
      method: 'POST',
      headers: await iso.sessionHeaders(writer),
    })
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 404, JSON.stringify(body))
    assert.equal(body.error?.code, 'upload_cancel_not_found')
  })
})
