import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth, regulatedMutationHeaders } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: HTTP complete/land refuse for validated tips (#172).
 * Catches: workspace.merge + import.zip refuse on validated; allow on non-validated;
 *          same refuse for write / maintain / Owner.
 * Misses: UI steer onto safe branch (#173); streaming zip limits (#174).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { ensureRepository } = await import('../../src/packages/authz/lib/repositoryStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const {
  ensureDefaultBranchValidated,
  markBranchValidated,
} = await import('../../src/packages/merge/index.js')

const ns = 'vb-c172'
const repoName = 'r'
assert.equal((await createNamespaceAuthz(iso.admin, ns, 'none')).ok, true)
const repo = await ensureRepository(ns, repoName)
assert.ok(repo)
await ensureDefaultBranchValidated(repo.id, 'main')
await markBranchValidated({
  repositoryId: repo.id,
  branch: 'feature',
  markedBy: 'test|admin',
  reason: 'Feature tip validated for complete refuse (#172)',
  changeControlId: 'CC-2026-172-mark',
})

type RoleSeat = 'write' | 'maintain' | 'admin'
const actors: Array<{ label: string; user: ReturnType<typeof iso.person>; seat: RoleSeat }> = []
for (const seat of ['write', 'maintain', 'admin'] as const) {
  const user = iso.person(`vb-c172-${seat}`)
  await preparePrincipal(user)
  await iso.grantRole(user, 'user')
  assert.equal((await setRepoCollaborator(ns, repoName, user, seat)).ok, true)
  actors.push({ label: seat, user, seat })
}

// Namespace Owner (creator) — tip gate must still refuse.
await preparePrincipal(iso.admin)
await iso.grantRole(iso.admin, 'admin')
assert.equal((await setRepoCollaborator(ns, repoName, iso.admin, 'admin')).ok, true)
actors.push({ label: 'owner-admin', user: iso.admin, seat: 'admin' })

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let restoreUpstream: () => void
let mutatingUpstreamHits = 0

beforeEach(() => {
  mutatingUpstreamHits = 0
  restoreUpstream = setUpstreamFetch(async (url, init) => {
    const path = new URL(String(url)).pathname
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') mutatingUpstreamHits += 1
    if (method === 'GET' && path.endsWith('/branches')) {
      return json({
        branches: [
          { name: 'main', commit_id: 'main-tip' },
          { name: 'feature', commit_id: 'feat-tip' },
          { name: 'develop', commit_id: 'dev-tip' },
        ],
      })
    }
    if (method === 'GET' && /\/branches\/[^/]+$/.test(path)) {
      return json({ branch: { name: 'x', commit_id: 'tip' } })
    }
    return json({ status: 'ok', commit: { id: 'landed' } })
  })
})
afterEach(() => restoreUpstream())

async function call(
  user: (typeof actors)[number]['user'],
  path: string,
  method: string,
  body: Record<string, unknown> = {},
) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  const signed = await regulatedMutationHeaders(user, {
    method,
    path,
    body,
    reason: 'Complete/land attempt for validated-branch refuse (#172)',
  })
  const res = await app.request(path, {
    method,
    headers: {
      ...(await iso.sessionHeaders(user)),
      ...signed,
      'content-type': 'application/json',
      'x-mice-change-control-id': `CC-2026-172-${method}-${path.length}`,
    },
    body: Object.keys(body).length ? JSON.stringify(body) : undefined,
  })
  const payload = (await res.json()) as { error?: { code?: string; detail?: string } }
  return { res, payload }
}

describe('completes refuse validated branch targets (#172)', () => {
  for (const actor of actors) {
    it(`refuses workspace.merge onto validated main for ${actor.label}`, async () => {
      mutatingUpstreamHits = 0
      const path = `/api/repos/${ns}/${repoName}/workspaces/ws-main/merge/main`
      const { res, payload } = await call(actor.user, path, 'POST', {
        message: 'land upload',
      })
      assert.equal(res.status, 403, `${actor.label}: ${JSON.stringify(payload)}`)
      assert.equal(payload.error?.code, 'validated_branch')
      assert.match(payload.error?.detail ?? '', /Validated branch/i)
      assert.equal(mutatingUpstreamHits, 0, `${actor.label}: must not reach oxen`)
    })
  }

  it('refuses workspace.merge onto Owner-marked feature; allows develop', async () => {
    const writer = actors.find((a) => a.seat === 'write')!
    const blocked = await call(
      writer.user,
      `/api/repos/${ns}/${repoName}/workspaces/ws-feat/merge/feature`,
      'POST',
      { message: 'land' },
    )
    assert.equal(blocked.res.status, 403)
    assert.equal(blocked.payload.error?.code, 'validated_branch')

    mutatingUpstreamHits = 0
    const allowed = await call(
      writer.user,
      `/api/repos/${ns}/${repoName}/workspaces/ws-dev/merge/develop`,
      'POST',
      { message: 'land' },
    )
    assert.equal(allowed.res.status, 200, JSON.stringify(allowed.payload))
    assert.ok(mutatingUpstreamHits >= 1)
  })

  it('refuses import.zip onto validated main; allows develop', async () => {
    const writer = actors.find((a) => a.seat === 'write')!
    const blocked = await call(
      writer.user,
      `/api/repos/${ns}/${repoName}/import/upload/main/incoming`,
      'POST',
      {},
    )
    assert.equal(blocked.res.status, 403)
    assert.equal(blocked.payload.error?.code, 'validated_branch')
    assert.match(blocked.payload.error?.detail ?? '', /Validated branch/i)

    mutatingUpstreamHits = 0
    const allowed = await call(
      writer.user,
      `/api/repos/${ns}/${repoName}/import/upload/develop/incoming`,
      'POST',
      {},
    )
    assert.equal(allowed.res.status, 200, JSON.stringify(allowed.payload))
    assert.ok(mutatingUpstreamHits >= 1)
  })

  it('refuses import.zip onto validated feature for maintain', async () => {
    const maintainer = actors.find((a) => a.seat === 'maintain')!
    const { res, payload } = await call(
      maintainer.user,
      `/api/repos/${ns}/${repoName}/import/upload/feature/pack`,
      'POST',
      {},
    )
    assert.equal(res.status, 403)
    assert.equal(payload.error?.code, 'validated_branch')
  })
})
