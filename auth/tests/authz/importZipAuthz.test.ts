import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: zip import authorize at Write (#163).
 * Catches: interpretRequest import.zip; writer allow / reader deny; not URL-import disabled.
 * Misses: streaming unpack limits (#174); validated-branch refuse (#172).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { interpretRequest } = await import(
  '../../src/packages/authentication/lib/session/requestInterpretation.js'
)
const { authorizeApiRequest } = await import('../../src/packages/authz/lib/authz.js')

const writer = iso.person('zip-writer')
const reader = iso.person('zip-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'zipns', 'none')).ok, true)
await setRepoCollaborator('zipns', 'r', writer, 'write')
await setRepoCollaborator('zipns', 'r', reader, 'read')

let upstreamHits = 0
let restoreUpstream: () => void = () => {}

beforeEach(() => {
  upstreamHits = 0
  restoreUpstream = setUpstreamFetch(async (url, init) => {
    const path = new URL(String(url)).pathname
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET' && /\/branches\/[^/]+$/.test(path)) {
      return new Response(JSON.stringify({ branch: { name: 'wip', commit_id: 'wip-tip' } }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (method === 'POST' && path.includes('/import/upload/')) {
      upstreamHits += 1
      return new Response(
        JSON.stringify({
          status: 'success',
          status_message: 'resource_created',
          commit: { id: 'zipcommit1' },
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ status: 'ok' }), {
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

const ZIP_PATH = '/api/repos/zipns/r/import/upload/wip/bulk'

describe('import.zip authorize at write (#163)', () => {
  it('classifies POST import/upload as import.zip at Write', () => {
    const r = interpretRequest('POST', ZIP_PATH)
    assert.equal(r.action, 'import.zip')
    assert.equal(r.authzAction, 'import.zip')
    assert.equal(r.minRole, 'write')
    assert.equal(r.recognized, true)
    assert.equal(r.detail?.branch, 'wip')
  })

  it('Write collaborator may zip-import; Read may not', async () => {
    const w = await authorizeApiRequest({
      user: writer,
      via: 'session',
      method: 'POST',
      pathname: ZIP_PATH,
    })
    assert.equal(w.allow, true)
    const r = await authorizeApiRequest({
      user: reader,
      via: 'session',
      method: 'POST',
      pathname: ZIP_PATH,
    })
    assert.equal(r.allow, false)
  })

  it('proxies zip import for writer and never treats it as url_import_disabled', async () => {
    const form = new FormData()
    form.append('file', new Blob(['pk\x03\x04']), 't.zip')
    form.append('commit_message', 'unpack archive for authz test')
    form.append('name', 'Zip Writer')
    form.append('email', 'zip@mice.local')
    // import.zip is create-shaped — no reason/signature ceremony required.
    const res = await appFor(writer).request(ZIP_PATH, {
      method: 'POST',
      headers: await iso.sessionHeaders(writer),
      body: form,
    })
    const body = (await res.json()) as {
      error?: { code?: string; detail?: string }
      commit?: { id?: string }
      status_message?: string
    }
    assert.equal(res.status, 200, JSON.stringify(body))
    assert.equal(upstreamHits, 1)
    assert.notEqual(body.error?.code, 'url_import_disabled')
    assert.equal(body.commit?.id, 'zipcommit1')
  })

  it('refuses zip import for reader without hitting upstream', async () => {
    const form = new FormData()
    form.append('file', new Blob(['pk\x03\x04']), 't.zip')
    form.append('commit_message', 'should not unpack')
    form.append('name', 'Zip Reader')
    form.append('email', 'reader@mice.local')
    const res = await appFor(reader).request(ZIP_PATH, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(reader)),
        'x-mice-reason': 'reader attempt zip import',
      },
      body: form,
    })
    assert.equal(res.status, 403)
    assert.equal(upstreamHits, 0)
  })
})
