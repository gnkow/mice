import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { prepareExportUntilReady } from './exportPrepareHelper.js'

/**
 * Seam: export resolves Pin before oxen download (#178).
 * Catches: branch→tip rewrite on upstream; explicit commit id passthrough.
 * Misses: prepared artifact packaging (#181).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { resetPreparedExportStore } = await import(
  '../../src/packages/proxy/lib/exportPreparedStore.js'
)

const reader = iso.person('export-pin-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'pinns', 'none')).ok, true)
await setRepoCollaborator('pinns', 'r', reader, 'read')

const PIN = 'abcdef0123456789abcdef0123456789'
let restoreUpstream: () => void = () => {}
let upstreamUrls: string[] = []

beforeEach(() => {
  resetPreparedExportStore({ rootDir: mkdtempSync(join(tmpdir(), 'mice-export-')) })
  upstreamUrls = []
  restoreUpstream = setUpstreamFetch(async (url) => {
    const href = String(url)
    upstreamUrls.push(href)
    if (href.includes('/branches/')) {
      return new Response(
        JSON.stringify({ status: 'ok', branch: { name: 'main', commit_id: PIN } }),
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
      status: 200,
      headers: { 'content-type': 'application/zip' },
    })
  })
})
afterEach(() => {
  restoreUpstream()
  resetPreparedExportStore()
})

function appFor(user: typeof reader) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('export Pin HTTP (#178)', () => {
  it('resolves a branch name to a Pin before streaming export', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = '/api/repos/pinns/r/export/download/main/data'
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200, await res.text())
    assert.equal(res.headers.get('x-mice-export-pin'), PIN)
    assert.equal(res.headers.get('x-mice-export-from-branch'), 'main')
    const exportHits = upstreamUrls.filter((u) => u.includes('/export/download/'))
    assert.equal(exportHits.length, 1, JSON.stringify(upstreamUrls))
    assert.match(exportHits[0]!, new RegExp(`/export/download/${PIN}/data`))
    assert.doesNotMatch(exportHits[0]!, /\/export\/download\/main\//)
  })

  it('exports an explicit commit id without a branch tip lookup', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/pinns/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200, await res.text())
    assert.equal(res.headers.get('x-mice-export-pin'), PIN)
    assert.equal(res.headers.get('x-mice-export-from-branch'), null)
    assert.equal(
      upstreamUrls.filter((u) => u.includes('/branches/')).length,
      0,
      JSON.stringify(upstreamUrls),
    )
    const exportHits = upstreamUrls.filter((u) => u.includes('/export/download/'))
    assert.equal(exportHits.length, 1)
    assert.match(exportHits[0]!, new RegExp(`/export/download/${PIN}$`))
  })
})
