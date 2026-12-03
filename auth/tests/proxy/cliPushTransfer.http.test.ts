import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth, regulatedMutationHeaders } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: CLI push (commit.publish) Outcome carries commit-level transfer_manifest (#186).
 * Catches: cli_push kind + digests from injected commit tree.
 * Misses: real oxen materialize (lister seam).
 */

const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const { useCommitTreeLister } = await import('../../src/packages/audit/lib/commitTransferManifest.js')

const writer = iso.person('clipush-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'clipush', 'none')).ok, true)
await setRepoCollaborator('clipush', 'r', writer, 'write')

const FILE_A = createHash('sha256').update('alpha').digest('hex')
const FILE_B = createHash('sha256').update('beta').digest('hex')

let restoreUpstream: () => void = () => {}
beforeEach(() => {
  useCommitTreeLister(async (_ns, _repo, commitId) => {
    assert.equal(commitId, 'c-push-1')
    return [
      { path: 'data/a.txt', sha256: FILE_A },
      { path: 'data/b.txt', sha256: FILE_B },
    ]
  })
  restoreUpstream = setUpstreamFetch(async () => {
    return new Response(
      JSON.stringify({
        status: 'ok',
        status_message: 'resource_created',
        commit: { id: 'c-push-1' },
      }),
      { headers: { 'content-type': 'application/json' } },
    )
  })
})
afterEach(() => {
  useCommitTreeLister(null)
  restoreUpstream()
})

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('CLI push transfer manifest HTTP (#186)', () => {
  it('records commit-level cli_push manifest on commit.publish Outcome', async () => {
    const path = '/api/repos/clipush/r/commits/c-push-1/complete'
    const signed = await regulatedMutationHeaders(writer, {
      method: 'POST',
      path,
      body: {},
      reason: 'Publish plate run results via CLI push',
    })
    const res = await appFor(writer).request(path, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        ...signed,
        'content-type': 'application/json',
        'x-mice-change-control-id': 'CC-2026-186',
      },
      body: JSON.stringify({}),
    })
    assert.equal(res.status, 200, await res.text())

    const outcomes = (await listAllAuditEvents()).filter(
      (e) => e.action === 'commit.publish' && e.phase === 'outcome' && e.repo === 'r',
    )
    assert.ok(outcomes.length >= 1, JSON.stringify(outcomes))
    const outcome = outcomes[outcomes.length - 1]!
    const manifest = outcome.detail?.transfer_manifest as {
      schema?: string
      kind?: string
      files?: Array<{ path?: string; sha256?: string }>
    }
    assert.equal(manifest?.schema, 'mice.transfer_manifest.v1')
    assert.equal(manifest?.kind, 'cli_push')
    assert.equal(manifest?.files?.length, 2)
    assert.equal(manifest?.files?.[0]?.path, 'data/a.txt')
    assert.equal(manifest?.files?.[0]?.sha256, FILE_A)
    assert.equal(manifest?.files?.[1]?.sha256, FILE_B)
    assert.equal(outcome.detail?.commit_id, 'c-push-1')
  })
})
