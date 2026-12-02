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
 * Seam: ranged resume of prepared export (#182).
 * Catches: Accept-Ranges; 206 partial; concat of interrupt+resume verifies.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const {
  EXPORT_ARTIFACT_CONTENT_TYPE,
  verifyPreparedExportArtifact,
} = await import('../../src/packages/proxy/lib/exportArtifact.js')
const { resetPreparedExportStore } = await import(
  '../../src/packages/proxy/lib/exportPreparedStore.js'
)
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')

const reader = iso.person('export-range-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'rangens', 'none')).ok, true)
await setRepoCollaborator('rangens', 'r', reader, 'read')

const PIN = 'abcdef0123456789abcdef0123456789'
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6, 5, 4])
let restoreUpstream: () => void = () => {}
let oxenExportHits = 0

beforeEach(() => {
  resetPreparedExportStore({ rootDir: mkdtempSync(join(tmpdir(), 'mice-export-')) })
  oxenExportHits = 0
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
    if (href.includes('/export/download/')) oxenExportHits += 1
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

describe('export prepared Range HTTP (#182)', () => {
  it('advertises Accept-Ranges and serves a 206 partial', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/rangens/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const full = await app.request(path, { method: 'GET', headers })
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.equal(full.headers.get('content-type'), EXPORT_ARTIFACT_CONTENT_TYPE)
    const total = Number(full.headers.get('content-length'))
    assert.ok(total > 10)

    const mid = Math.floor(total / 2)
    const rangeHeaders = new Headers(headers)
    rangeHeaders.set('Range', `bytes=0-${mid - 1}`)
    const partial = await app.request(path, { method: 'GET', headers: rangeHeaders })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), `bytes 0-${mid - 1}/${total}`)
    assert.equal(Number(partial.headers.get('content-length')), mid)
  })

  it('resumes after interrupt to a complete valid artifact without re-fetching oxen', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/rangens/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    assert.equal(oxenExportHits, 1)
    const first = await app.request(path, { method: 'GET', headers })
    assert.equal(first.status, 200)
    const full = new Uint8Array(await first.arrayBuffer())
    const total = full.byteLength
    const cut = Math.floor(total * 0.4)
    const head = full.subarray(0, cut)

    const resumeHeaders = new Headers(headers)
    resumeHeaders.set('Range', `bytes=${cut}-`)
    const resume = await app.request(path, { method: 'GET', headers: resumeHeaders })
    assert.equal(resume.status, 206)
    assert.equal(oxenExportHits, 1, 'resume should hit prepared store, not oxen')
    const tail = new Uint8Array(await resume.arrayBuffer())
    const reassembled = new Uint8Array(head.length + tail.length)
    reassembled.set(head, 0)
    reassembled.set(tail, head.length)
    assert.deepEqual(reassembled, full)
    const verified = verifyPreparedExportArtifact(reassembled)
    assert.equal(verified.ok, true)
  })
})
