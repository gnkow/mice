import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: separate export action default-with-Read (#164).
 * Catches: interpretRequest export; predefined Read allow; custom Read without
 * export fine deny; HTTP proxy allow/deny.
 * Misses: size/rate alerts (#180); prepared export artifact (#181).
 * Note: successful export hits upstream tip + dir list(s) + download after #178/#179.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal, authorizeApiRequest } = await import(
  '../../src/packages/authz/lib/authz.js'
)
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { createCustomRepoRole } = await import('../../src/packages/authz/lib/customRoles.js')
const { interpretRequest } = await import(
  '../../src/packages/authentication/lib/session/requestInterpretation.js'
)

const reader = iso.person('export-reader')
const noExport = iso.person('export-no-fine')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
await preparePrincipal(noExport)
await iso.grantRole(noExport, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'expns', 'none')).ok, true)
await setRepoCollaborator('expns', 'r', reader, 'read')

const custom = await createCustomRepoRole('expns', {
  name: 'read-no-export',
  base: 'read',
  permissions: [],
})
assert.equal(custom.ok, true)
if (custom.ok) {
  await setRepoCollaborator('expns', 'r', noExport, custom.role.id)
}

let upstreamHits = 0
let restoreUpstream: () => void = () => {}

beforeEach(() => {
  upstreamHits = 0
  restoreUpstream = setUpstreamFetch(async (url) => {
    upstreamHits += 1
    const href = String(url)
    if (href.includes('/branches/')) {
      return new Response(
        JSON.stringify({
          status: 'ok',
          branch: { name: 'main', commit_id: 'a'.repeat(32) },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href.includes('/dir/')) {
      return new Response(
        JSON.stringify({ status: 'success', entries: [], page_number: 1, total_pages: 1 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'application/zip' },
    })
  })
})
afterEach(() => restoreUpstream())

function appFor(user: typeof reader) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

const EXPORT_PATH = '/api/repos/expns/r/export/download/main/data'

describe('export action authorize at Read (#164)', () => {
  it('classifies GET export/download as export at Read', () => {
    const r = interpretRequest('GET', EXPORT_PATH)
    assert.equal(r.action, 'export')
    assert.equal(r.authzAction, 'export')
    assert.equal(r.minRole, 'read')
    assert.equal(r.recognized, true)
    assert.equal(r.detail?.branch, 'main')
  })

  it('predefined Read may export; custom Read without export fine may not', async () => {
    const allowed = await authorizeApiRequest({
      user: reader,
      via: 'session',
      method: 'GET',
      pathname: EXPORT_PATH,
    })
    assert.equal(allowed.allow, true)

    const denied = await authorizeApiRequest({
      user: noExport,
      via: 'session',
      method: 'GET',
      pathname: EXPORT_PATH,
    })
    assert.equal(denied.allow, false)
  })

  it('custom Read without export fine can still read ordinary files', async () => {
    const r = await authorizeApiRequest({
      user: noExport,
      via: 'session',
      method: 'GET',
      pathname: '/api/repos/expns/r/file/main/readme.txt',
    })
    assert.equal(r.allow, true)
  })

  it('proxies export for predefined Read', async () => {
    const res = await appFor(reader).request(EXPORT_PATH, {
      method: 'GET',
      headers: await iso.sessionHeaders(reader),
    })
    assert.equal(res.status, 200, await res.text())
    // #178/#179: tip resolve + dir list + pinned download
    assert.ok(upstreamHits >= 3, `expected ≥3 upstream hits, got ${upstreamHits}`)
  })

  it('refuses export for custom Read without export fine without hitting upstream', async () => {
    const res = await appFor(noExport).request(EXPORT_PATH, {
      method: 'GET',
      headers: await iso.sessionHeaders(noExport),
    })
    assert.equal(res.status, 403)
    assert.equal(upstreamHits, 0)
  })
})
