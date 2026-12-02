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
 * Seam: export returns prepared artifact (#181/#182).
 * Catches: content-type + header; manifest-first body; truncated body fails verify.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const {
  EXPORT_ARTIFACT_CONTENT_TYPE,
  EXPORT_ARTIFACT_HEADER,
  EXPORT_MANIFEST_ENTRY,
  EXPORT_PAYLOAD_ENTRY,
  parseStoreZipEntries,
  verifyPreparedExportArtifact,
} = await import('../../src/packages/proxy/lib/exportArtifact.js')
const { resetPreparedExportStore } = await import(
  '../../src/packages/proxy/lib/exportPreparedStore.js'
)
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')

const reader = iso.person('export-artifact-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'artns', 'none')).ok, true)
await setRepoCollaborator('artns', 'r', reader, 'read')

const PIN = 'abcdef0123456789abcdef0123456789'
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7])
let restoreUpstream: () => void = () => {}

beforeEach(() => {
  resetPreparedExportStore({ rootDir: mkdtempSync(join(tmpdir(), 'mice-export-')) })
  restoreUpstream = setUpstreamFetch(async (url) => {
    const href = String(url)
    if (href.includes('/branches/')) {
      return new Response(
        JSON.stringify({ status: 'ok', branch: { name: 'main', commit_id: PIN } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href.includes('/dir/')) {
      return new Response(
        JSON.stringify({
          status: 'success',
          dir: { size: ZIP.byteLength },
          entries: [{ filename: 'a.txt', is_dir: false, size: ZIP.byteLength }],
          page_number: 1,
          total_pages: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(ZIP, {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-length': String(ZIP.byteLength),
      },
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

describe('export prepared artifact HTTP (#181/#182)', () => {
  it('returns a verifiable prepared artifact with manifest first', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/artns/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), EXPORT_ARTIFACT_CONTENT_TYPE)
    assert.equal(res.headers.get(EXPORT_ARTIFACT_HEADER), '1')
    const body = new Uint8Array(await res.arrayBuffer())
    const entries = parseStoreZipEntries(body)
    assert.equal(entries[0]?.name, EXPORT_MANIFEST_ENTRY)
    assert.equal(entries[1]?.name, EXPORT_PAYLOAD_ENTRY)
    assert.deepEqual(entries[1]?.data, ZIP)
    const verified = verifyPreparedExportArtifact(body)
    assert.equal(verified.ok, true)
  })

  it('truncated download body fails verification', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/artns/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200)
    const body = new Uint8Array(await res.arrayBuffer())
    const truncated = body.subarray(0, Math.floor(body.length * 0.4))
    const verified = verifyPreparedExportArtifact(truncated)
    assert.equal(verified.ok, false)
  })
})
