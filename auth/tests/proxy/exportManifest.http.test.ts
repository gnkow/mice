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
 * Seam: export attaches completeness manifest (#179).
 * Catches: Pin + file_count on happy path; omitted/denied path listed.
 * Misses: prepared artifact packaging (#181).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const {
  decodeExportManifestHeader,
  EXPORT_MANIFEST_HEADER,
  setExportPathGate,
} = await import('../../src/packages/proxy/lib/exportManifest.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { resetPreparedExportStore } = await import(
  '../../src/packages/proxy/lib/exportPreparedStore.js'
)

const reader = iso.person('export-manifest-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'manifns', 'none')).ok, true)
await setRepoCollaborator('manifns', 'r', reader, 'read')

const PIN = 'abcdef0123456789abcdef0123456789'
let restoreUpstream: () => void = () => {}
let restoreGate: () => void = () => {}

beforeEach(() => {
  resetPreparedExportStore({ rootDir: mkdtempSync(join(tmpdir(), 'mice-export-')) })
  restoreGate = () => {}
  restoreUpstream = setUpstreamFetch(async (url) => {
    const href = String(url)
    if (href.includes('/branches/')) {
      return new Response(
        JSON.stringify({ status: 'ok', branch: { name: 'main', commit_id: PIN } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href.includes('/dir/')) {
      // Root listing for export of whole repo / data subtree.
      const entries = href.includes('/data')
        ? [
            { filename: 'keep.csv', is_dir: false },
            { filename: 'secret.bin', is_dir: false },
          ]
        : [
            { filename: 'readme.md', is_dir: false },
            { filename: 'data', is_dir: true },
          ]
      return new Response(
        JSON.stringify({
          status: 'success',
          entries,
          page_number: 1,
          total_pages: 1,
        }),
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
  restoreGate()
  resetPreparedExportStore()
})

function appFor(user: typeof reader) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('export manifest HTTP (#179)', () => {
  it('attaches a manifest with Pin and file counts on export', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/manifns/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200, await res.text())
    const raw = res.headers.get(EXPORT_MANIFEST_HEADER)
    assert.ok(raw, 'missing export manifest header')
    const manifest = decodeExportManifestHeader(raw!)
    assert.equal(manifest.pin, PIN)
    assert.equal(manifest.root, '')
    assert.equal(manifest.file_count, 3) // readme.md + data/keep.csv + data/secret.bin
    assert.deepEqual(manifest.omitted, [])
  })

  it('lists an authz-omitted path on the manifest and withholds the archive', async () => {
    restoreGate = setExportPathGate((path) => !path.endsWith('secret.bin'))
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const res = await app.request(`/api/repos/manifns/r/export/download/${PIN}/data`, {
      method: 'GET',
      headers,
    })
    assert.equal(res.status, 409, await res.clone().text())
    const body = (await res.json()) as {
      error?: { code?: string; manifest?: { file_count: number; omitted: { path: string; reason: string }[] } }
    }
    assert.equal(body.error?.code, 'export_omitted_paths')
    assert.equal(body.error?.manifest?.file_count, 1)
    assert.deepEqual(body.error?.manifest?.omitted, [
      { path: 'data/secret.bin', reason: 'authz' },
    ])
    const raw = res.headers.get(EXPORT_MANIFEST_HEADER)
    assert.ok(raw)
    assert.deepEqual(decodeExportManifestHeader(raw!).omitted[0]?.path, 'data/secret.bin')
  })
})
