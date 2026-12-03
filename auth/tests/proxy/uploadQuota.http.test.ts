import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: create enforces Settings limits; complete commits (#183).
 * Catches: 413/429/507 without upstream; used bytes after complete.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { readRepository } = await import('../../src/packages/authz/stores.js')
const {
  createMemoryUploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')
const { namespaceQuotaUsedBytes } = await import('../../src/packages/audit/lib/uploadQuotaStore.js')
const {
  productDefaultTransferLimits,
  setTransferLimits,
} = await import('../../src/packages/audit/lib/transferLimits.js')

const writer = iso.person('quota-upload-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'qqns', 'none')).ok, true)
await setRepoCollaborator('qqns', 'r', writer, 'write')

let upstreamHits = 0
let restoreUpstream: () => void = () => {}

beforeEach(async () => {
  useUploadIntentStore(createMemoryUploadIntentStore())
  await setTransferLimits({
    ...productDefaultTransferLimits(),
    nsStorageQuotaBytes: 100,
    nsMaxConcurrentUploads: 5,
    repoMaxConcurrentUploads: 5,
  })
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

async function namespaceId(): Promise<string> {
  const row = await readRepository('qqns', 'r')
  assert.ok(row)
  return row.namespaceId
}

describe('upload quota HTTP (#183)', () => {
  it('reserves on create, refuses over storage quota, commits on complete', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)
    const uploadA = 'vqhttp-a'
    const uploadB = 'vqhttp-b'

    const createA = await app.request(`/api/repos/qqns/r/versions/${uploadA}/create`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ hash: uploadA, file_name: 'a.bin', size: 60 }),
    })
    assert.equal(createA.status, 200, await createA.text())
    assert.equal(await namespaceQuotaUsedBytes(await namespaceId()), 60)

    const hitsAfterA = upstreamHits
    const createB = await app.request(`/api/repos/qqns/r/versions/${uploadB}/create`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ hash: uploadB, file_name: 'b.bin', size: 50 }),
    })
    const bodyB = (await createB.json()) as {
      status_message?: string
      error?: { code?: string; limit_bytes?: number; used_bytes?: number }
    }
    assert.equal(createB.status, 507, JSON.stringify(bodyB))
    assert.equal(bodyB.status_message, 'insufficient_storage')
    assert.equal(bodyB.error?.code, 'storage_quota_exceeded')
    assert.equal(bodyB.error?.limit_bytes, 100)
    assert.equal(bodyB.error?.used_bytes, 60)
    assert.equal(upstreamHits, hitsAfterA)

    const completeA = await app.request(`/api/repos/qqns/r/versions/${uploadA}/complete`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ num_chunks: 1 }),
    })
    assert.equal(completeA.status, 200, await completeA.text())
    assert.equal(await namespaceQuotaUsedBytes(await namespaceId()), 60)
  })

  it('refuses create over max upload bytes with 413', async () => {
    await setTransferLimits({
      ...productDefaultTransferLimits(),
      nsMaxUploadBytes: 10,
    })
    const res = await appFor(writer).request(`/api/repos/qqns/r/versions/vq-big/create`, {
      method: 'POST',
      headers: { ...(await iso.sessionHeaders(writer)), 'content-type': 'application/json' },
      body: JSON.stringify({ hash: 'vq-big', file_name: 'big.bin', size: 11 }),
    })
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 413, JSON.stringify(body))
    assert.equal(body.error?.code, 'upload_too_large')
    assert.equal(upstreamHits, 0)
  })

  it('refuses create when concurrent limit is 0 with 429', async () => {
    await setTransferLimits({
      ...productDefaultTransferLimits(),
      nsMaxConcurrentUploads: 0,
      repoMaxConcurrentUploads: 0,
    })
    const res = await appFor(writer).request(`/api/repos/qqns/r/versions/vq-block/create`, {
      method: 'POST',
      headers: { ...(await iso.sessionHeaders(writer)), 'content-type': 'application/json' },
      body: JSON.stringify({ hash: 'vq-block', file_name: 'x.bin', size: 1 }),
    })
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 429, JSON.stringify(body))
    assert.equal(body.error?.code, 'concurrent_uploads_exceeded')
    assert.equal(upstreamHits, 0)
  })

  it('refuses create when size is missing', async () => {
    const res = await appFor(writer).request(`/api/repos/qqns/r/versions/vq-nosize/create`, {
      method: 'POST',
      headers: { ...(await iso.sessionHeaders(writer)), 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.equal(body.error?.code, 'upload_size_invalid')
  })
})
