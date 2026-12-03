import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'
import { digestTransferManifest } from '../../src/packages/audit/lib/transferManifest.js'

/**
 * Seam: completed zip import writes one transfer lineage op (#177).
 * Catches: lineage presence after complete; manifest digest reference.
 * Misses: chunked complete (same append path); Audit UI.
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
const { queryLineage } = await import('../../src/packages/namespaces/lib/lineage.js')
const {
  productDefaultTransferLimits,
  setTransferLimits,
} = await import('../../src/packages/audit/lib/transferLimits.js')

const writer = iso.person('tl-zip-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'tllinns', 'none')).ok, true)
await setRepoCollaborator('tllinns', 'r', writer, 'write')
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
        commit: { id: 'c-tl-zip' },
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

describe('transfer lineage HTTP zip import (#177)', () => {
  it('records one transfer lineage op referencing the manifest after complete', async () => {
    const payload = new TextEncoder().encode('tl-zip-body')
    const fileDigest = createHash('sha256').update(payload).digest('hex')
    const zip = buildStoreZip([{ name: 'runs/a.txt', data: payload }])

    const form = new FormData()
    form.append('file', new Blob([Uint8Array.from(zip)]), 'pack.zip')
    form.append('commit_message', 'import with transfer lineage')

    const res = await appFor(writer).request(
      '/api/repos/tllinns/r/import/upload/wip/bulk',
      {
        method: 'POST',
        headers: await iso.sessionHeaders(writer),
        body: form,
      },
    )
    assert.equal(res.status, 200, await res.text())

    const outcomes = (await listAllAuditEvents()).filter(
      (e) => e.action === 'import.zip' && e.phase === 'outcome' && e.repo === 'r',
    )
    assert.ok(outcomes.length >= 1)
    const outcome = outcomes[outcomes.length - 1]!
    const manifest = outcome.detail?.transfer_manifest as Parameters<
      typeof digestTransferManifest
    >[0]
    assert.ok(manifest)
    assert.equal(manifest.files[0]?.sha256, fileDigest)

    const { operations } = await queryLineage({
      namespace: 'tllinns',
      repo: 'r',
      kind: 'transfer',
    })
    assert.equal(operations.length, 1, JSON.stringify(operations))
    const op = operations[0]!
    assert.equal(op.kind, 'transfer')
    assert.equal(op.inputs.length, 0)
    assert.equal(op.outputs.length, 0)
    assert.equal(op.commitId, 'c-tl-zip')
    assert.equal(op.auditEventId, outcome.id)
    assert.equal(op.detail?.transfer_manifest_digest, digestTransferManifest(manifest))
    assert.equal(op.detail?.transfer_manifest_kind, 'zip_import')
    assert.equal(op.detail?.file_count, 1)
  })
})
