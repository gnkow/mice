import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: CLI clone complete Outcome carries commit-level transfer_manifest (#187).
 * Catches: BFF-only POST …/clone/complete; cli_clone kind + digests.
 * Misses: mice CLI post-clone wiring.
 */

const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const { useCommitTreeLister } = await import('../../src/packages/audit/lib/commitTransferManifest.js')
const { queryLineage } = await import('../../src/packages/namespaces/lib/lineage.js')

const reader = iso.person('ciclone-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'ciclone', 'none')).ok, true)
await setRepoCollaborator('ciclone', 'r', reader, 'read')

const DIGEST = createHash('sha256').update('clone-body').digest('hex')

let restoreUpstream: () => void = () => {}
beforeEach(() => {
  useCommitTreeLister(async (_ns, _repo, commitId) => {
    assert.equal(commitId, 'c-clone-1')
    return [{ path: 'readme.md', sha256: DIGEST }]
  })
  // Must not be called — clone/complete is BFF-only.
  restoreUpstream = setUpstreamFetch(async () => {
    throw new Error('oxen must not receive clone/complete')
  })
})
afterEach(() => {
  useCommitTreeLister(null)
  restoreUpstream()
})

function appFor(user: typeof reader) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('CLI clone transfer manifest HTTP (#187)', () => {
  it('records cli_clone manifest on transfer.clone Outcome', async () => {
    const path = '/api/repos/ciclone/r/clone/complete'
    const res = await appFor(reader).request(path, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(reader)),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ commit_id: 'c-clone-1' }),
    })
    const text = await res.text()
    assert.equal(res.status, 200, text)
    const body = JSON.parse(text) as { commit_id?: string; file_count?: number }
    assert.equal(body.commit_id, 'c-clone-1')
    assert.equal(body.file_count, 1)

    const outcomes = (await listAllAuditEvents()).filter(
      (e) => e.action === 'transfer.clone' && e.phase === 'outcome' && e.repo === 'r',
    )
    assert.equal(outcomes.length, 1, JSON.stringify(outcomes))
    const outcome = outcomes[0]!
    const manifest = outcome.detail?.transfer_manifest as {
      kind?: string
      files?: Array<{ path?: string; sha256?: string }>
    }
    assert.equal(manifest?.kind, 'cli_clone')
    assert.equal(manifest?.files?.[0]?.path, 'readme.md')
    assert.equal(manifest?.files?.[0]?.sha256, DIGEST)

    const { operations } = await queryLineage({
      namespace: 'ciclone',
      repo: 'r',
      kind: 'transfer',
    })
    assert.equal(operations.length, 1)
    assert.equal(operations[0]!.detail?.transfer_manifest_kind, 'cli_clone')
    assert.equal(operations[0]!.commitId, 'c-clone-1')
  })
})
