import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: transfer over-limit refusal (#166).
 * Catches: chunk/zip Content-Length early 413; zip stream collect 413; upstream not hit.
 * Misses: production-sized caps (env-overridden here); mid-stream duplex error shape under undici.
 */
const CHUNK_CAP = 64
const ZIP_CAP = 128
const prevChunkCap = process.env.TRANSFER_CHUNK_MAX_BYTES
const prevZipCap = process.env.TRANSFER_ZIP_MAX_BYTES
process.env.TRANSFER_CHUNK_MAX_BYTES = String(CHUNK_CAP)
process.env.TRANSFER_ZIP_MAX_BYTES = String(ZIP_CAP)

const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => {
  iso.restore()
  if (prevChunkCap === undefined) delete process.env.TRANSFER_CHUNK_MAX_BYTES
  else process.env.TRANSFER_CHUNK_MAX_BYTES = prevChunkCap
  if (prevZipCap === undefined) delete process.env.TRANSFER_ZIP_MAX_BYTES
  else process.env.TRANSFER_ZIP_MAX_BYTES = prevZipCap
})

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')

const writer = iso.person('limit-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'limns', 'none')).ok, true)
await setRepoCollaborator('limns', 'r', writer, 'write')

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
    upstreamHits += 1
    // Drain stream bodies so duplex half completes cleanly on under-limit paths.
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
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

const CHUNK_PATH = '/api/repos/limns/r/versions/v1/chunks'
const ZIP_PATH = '/api/repos/limns/r/import/upload/wip/bulk'

describe('transfer body limits HTTP (#166)', () => {
  it('refuses chunk PUT when Content-Length exceeds the cap without hitting upstream', async () => {
    const res = await appFor(writer).request(CHUNK_PATH, {
      method: 'PUT',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': 'application/octet-stream',
        'content-length': String(CHUNK_CAP + 1),
      },
      body: new Uint8Array(CHUNK_CAP + 1),
    })
    const body = (await res.json()) as {
      status_message?: string
      error?: { code?: string; max_bytes?: number }
    }
    assert.equal(res.status, 413, JSON.stringify(body))
    assert.equal(body.status_message, 'payload_too_large')
    assert.equal(body.error?.code, 'body_too_large')
    assert.equal(body.error?.max_bytes, CHUNK_CAP)
    assert.equal(upstreamHits, 0)
  })

  it('proxies a chunk PUT at the cap', async () => {
    const res = await appFor(writer).request(CHUNK_PATH, {
      method: 'PUT',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': 'application/octet-stream',
        'content-length': String(CHUNK_CAP),
      },
      body: new Uint8Array(CHUNK_CAP),
    })
    assert.equal(res.status, 200, await res.text())
    assert.equal(upstreamHits, 1)
  })

  it('refuses zip import when Content-Length exceeds the cap without hitting upstream', async () => {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(ZIP_CAP)]), 'big.zip')
    form.append('commit_message', 'over limit zip')
    // Build a multipart body large enough that Content-Length alone exceeds the zip cap.
    const encoded = await new Response(form).arrayBuffer()
    assert.ok(encoded.byteLength > ZIP_CAP)

    const res = await appFor(writer).request(ZIP_PATH, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': 'multipart/form-data; boundary=----mice',
        'content-length': String(encoded.byteLength),
      },
      body: encoded,
    })
    const body = (await res.json()) as {
      status_message?: string
      error?: { code?: string; max_bytes?: number }
    }
    assert.equal(res.status, 413, JSON.stringify(body))
    assert.equal(body.status_message, 'payload_too_large')
    assert.equal(body.error?.code, 'body_too_large')
    assert.equal(body.error?.max_bytes, ZIP_CAP)
    assert.equal(upstreamHits, 0)
  })

  it('refuses zip import when the streamed body exceeds the cap without Content-Length', async () => {
    const boundary = '----micezip'
    // Minimal multipart whose payload alone exceeds ZIP_CAP (no Content-Length header).
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.zip"\r\nContent-Type: application/zip\r\n\r\n`
    const tail = `\r\n--${boundary}\r\nContent-Disposition: form-data; name="commit_message"\r\n\r\tover\r\n--${boundary}--\r\n`
    const payload = new Uint8Array(ZIP_CAP + 1)
    const bodyBytes = new Uint8Array(head.length + payload.length + tail.length)
    bodyBytes.set(new TextEncoder().encode(head), 0)
    bodyBytes.set(payload, head.length)
    bodyBytes.set(new TextEncoder().encode(tail), head.length + payload.length)

    const res = await appFor(writer).request(ZIP_PATH, {
      method: 'POST',
      headers: {
        ...(await iso.sessionHeaders(writer)),
        'content-type': `multipart/form-data; boundary=${boundary}`,
        // Intentionally omit content-length so collectBytesWithLimit enforces.
      },
      body: bodyBytes,
    })
    const body = (await res.json()) as {
      status_message?: string
      error?: { code?: string; max_bytes?: number }
    }
    assert.equal(res.status, 413, JSON.stringify(body))
    assert.equal(body.error?.code, 'body_too_large')
    assert.equal(body.error?.max_bytes, ZIP_CAP)
    assert.equal(upstreamHits, 0)
  })
})
