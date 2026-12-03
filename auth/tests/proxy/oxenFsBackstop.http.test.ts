import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: create refuses when oxen volume free space is too low (#184).
 * Catches: 507 filesystem_quota_exceeded without upstream; skip when unset.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const {
  createMemoryUploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')
const {
  productDefaultTransferLimits,
  setTransferLimits,
} = await import('../../src/packages/audit/lib/transferLimits.js')
const {
  resetOxenFreeSpaceProbe,
  useOxenFreeSpaceProbe,
} = await import('../../src/packages/audit/lib/oxenFsBackstop.js')

const writer = iso.person('fs-backstop-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'fsns', 'none')).ok, true)
await setRepoCollaborator('fsns', 'r', writer, 'write')

let upstreamHits = 0
let restoreUpstream: () => void = () => {}

beforeEach(async () => {
  useUploadIntentStore(createMemoryUploadIntentStore())
  await setTransferLimits(productDefaultTransferLimits())
  resetOxenFreeSpaceProbe()
  delete process.env.OXEN_DATA_DIR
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
afterEach(() => {
  restoreUpstream()
  resetOxenFreeSpaceProbe()
  delete process.env.OXEN_DATA_DIR
})

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('oxen filesystem backstop HTTP (#184)', () => {
  it('refuses create when free space is below declared size', async () => {
    process.env.OXEN_DATA_DIR = '/var/oxen/data'
    useOxenFreeSpaceProbe(async () => ({ availableBytes: 40 }))

    const hitsBefore = upstreamHits
    const res = await appFor(writer).request(`/api/repos/fsns/r/versions/fs-tight/create`, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ hash: 'fs-tight', file_name: 'a.bin', size: 50 }),
    })
    const body = (await res.json()) as {
      status_message?: string
      error?: { code?: string; available_bytes?: number; requested_bytes?: number }
    }
    assert.equal(res.status, 507, JSON.stringify(body))
    assert.equal(body.status_message, 'insufficient_storage')
    assert.equal(body.error?.code, 'filesystem_quota_exceeded')
    assert.equal(body.error?.available_bytes, 40)
    assert.equal(body.error?.requested_bytes, 50)
    assert.equal(upstreamHits, hitsBefore)
  })

  it('admits create when free space covers declared size', async () => {
    process.env.OXEN_DATA_DIR = '/var/oxen/data'
    useOxenFreeSpaceProbe(async () => ({ availableBytes: 50 }))

    const res = await appFor(writer).request(`/api/repos/fsns/r/versions/fs-ok/create`, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ hash: 'fs-ok', file_name: 'a.bin', size: 50 }),
    })
    assert.equal(res.status, 200, await res.text())
    assert.equal(upstreamHits, 1)
  })

  it('returns 503 when the free-space probe fails', async () => {
    process.env.OXEN_DATA_DIR = '/var/oxen/data'
    useOxenFreeSpaceProbe(async () => {
      throw new Error('statfs failed')
    })

    const hitsBefore = upstreamHits
    const res = await appFor(writer).request(`/api/repos/fsns/r/versions/fs-down/create`, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ hash: 'fs-down', file_name: 'a.bin', size: 1 }),
    })
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 503, JSON.stringify(body))
    assert.equal(body.error?.code, 'filesystem_unavailable')
    assert.equal(upstreamHits, hitsBefore)
  })
})
