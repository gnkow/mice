import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'

/**
 * Seam: zip import Outcome carries transfer_manifest (#176).
 * Catches: per-file sha256 + client_asserted name on import.zip Outcome.
 * Misses: chunked path (see uploadSha256.http.test); Audit UI rendering.
 */
const prevBody = process.env.TRANSFER_ZIP_MAX_BYTES
process.env.TRANSFER_ZIP_MAX_BYTES = '1048576'

const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => {
  iso.restore()
  if (prevBody === undefined) delete process.env.TRANSFER_ZIP_MAX_BYTES
  else process.env.TRANSFER_ZIP_MAX_BYTES = prevBody
})

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const {
  productDefaultTransferLimits,
  setTransferLimits,
} = await import('../../src/packages/audit/lib/transferLimits.js')

const writer = iso.person('manifest-zip-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'manifns', 'none')).ok, true)
await setRepoCollaborator('manifns', 'r', writer, 'write')
await setTransferLimits(productDefaultTransferLimits())

let restoreUpstream: () => void = () => {}

beforeEach(() => {
  restoreUpstream = setUpstreamFetch(async (url, init) => {
    const path = new URL(String(url)).pathname
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET' && /\/branches\/[^/]+$/.test(path)) {
      return new Response(JSON.stringify({ branch: { name: 'wip', commit_id: 'wip-tip' } }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(
      JSON.stringify({
        status: 'ok',
        status_message: 'resource_created',
        commit: { id: 'c-manifest' },
      }),
      { headers: { 'content-type': 'application/json' } },
    )
  })
})
afterEach(() => restoreUpstream())

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('transfer manifest HTTP zip import (#176)', () => {
  it('records per-file SHA-256 manifest on import.zip Outcome', async () => {
    const payload = new TextEncoder().encode('manifest-zip-body')
    const digest = createHash('sha256').update(payload).digest('hex')
    const zip = buildStoreZip([{ name: 'runs/a.txt', data: payload }])

    const form = new FormData()
    form.append('file', new Blob([Uint8Array.from(zip)]), 'pack.zip')
    form.append('commit_message', 'import with manifest')

    const res = await appFor(writer).request(
      '/api/repos/manifns/r/import/upload/wip/bulk',
      {
        method: 'POST',
        headers: await iso.sessionHeaders(writer),
        body: form,
      },
    )
    assert.equal(res.status, 200, await res.text())

    const events = (await listAllAuditEvents()).filter(
      (e) => e.action === 'import.zip' && e.phase === 'outcome' && e.repo === 'r',
    )
    assert.ok(events.length >= 1, JSON.stringify(events))
    const outcome = events[events.length - 1]!
    const manifest = outcome.detail?.transfer_manifest as {
      schema?: string
      kind?: string
      files?: Array<{
        path?: string
        sha256?: string
        client_asserted?: { name?: string }
      }>
    }
    assert.equal(manifest?.schema, 'mice.transfer_manifest.v1')
    assert.equal(manifest?.kind, 'zip_import')
    assert.equal(manifest?.files?.[0]?.path, 'runs/a.txt')
    assert.equal(manifest?.files?.[0]?.sha256, digest)
    assert.equal(manifest?.files?.[0]?.client_asserted?.name, 'runs/a.txt')
  })
})
