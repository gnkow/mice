import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'

/**
 * Seam: POST import/upload zip unpack limits from instance Settings (#174).
 * Catches: count/depth/size/ratio 422 before oxen; small happy-path proxies.
 * Misses: production-sized caps; special entries (#175).
 */
const prevBody = process.env.TRANSFER_ZIP_MAX_BYTES
process.env.TRANSFER_ZIP_MAX_BYTES = '1048576'

const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => {
  iso.restore()
  if (prevBody === undefined) delete process.env.TRANSFER_ZIP_MAX_BYTES
  else process.env.TRANSFER_ZIP_MAX_BYTES = prevBody
})

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const {
  productDefaultTransferLimits,
  setTransferLimits,
} = await import('../../src/packages/audit/lib/transferLimits.js')

const writer = iso.person('zip-limit-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'zipns', 'none')).ok, true)
await setRepoCollaborator('zipns', 'r', writer, 'write')

await setTransferLimits({
  ...productDefaultTransferLimits(),
  zipMaxUncompressedBytes: 100,
  zipMaxRatio: 10,
  zipMaxEntries: 3,
  zipMaxDepth: 2,
})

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
    return new Response(JSON.stringify({ status: 'ok', commit: { id: 'c1' } }), {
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

async function postZip(zipBytes: Uint8Array, filename = 't.zip') {
  const form = new FormData()
  form.append('file', new Blob([Uint8Array.from(zipBytes)]), filename)
  form.append('commit_message', 'zip unpack test')
  return appFor(writer).request(ZIP_PATH, {
    method: 'POST',
    headers: await iso.sessionHeaders(writer),
    body: form,
  })
}

describe('zip unpack limits HTTP (#174)', () => {
  it('proxies a small zip under unpack limits', async () => {
    const zip = buildStoreZip([
      { name: 'hello.txt', data: new TextEncoder().encode('hi') },
    ])
    const res = await postZip(zip)
    assert.equal(res.status, 200, await res.text())
    assert.equal(upstreamHits, 1)
  })

  it('refuses too many entries without hitting upstream', async () => {
    const zip = buildStoreZip([
      { name: 'a.txt', data: new Uint8Array([1]) },
      { name: 'b.txt', data: new Uint8Array([2]) },
      { name: 'c.txt', data: new Uint8Array([3]) },
      { name: 'd.txt', data: new Uint8Array([4]) },
    ])
    const res = await postZip(zip)
    const body = (await res.json()) as {
      status_message?: string
      error?: { code?: string }
    }
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.equal(body.status_message, 'unprocessable')
    assert.equal(body.error?.code, 'zip_too_many_entries')
    assert.equal(upstreamHits, 0)
  })

  it('refuses path depth over limit without hitting upstream', async () => {
    const zip = buildStoreZip([{ name: 'a/b/c.txt', data: new Uint8Array([1]) }])
    const res = await postZip(zip)
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.equal(body.error?.code, 'zip_path_too_deep')
    assert.equal(upstreamHits, 0)
  })

  it('refuses uncompressed size over limit without hitting upstream', async () => {
    const zip = buildStoreZip([{ name: 'big.bin', data: new Uint8Array(101) }])
    const res = await postZip(zip)
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.equal(body.error?.code, 'zip_uncompressed_too_large')
    assert.equal(upstreamHits, 0)
  })

  it('refuses high compression ratio without hitting upstream', async () => {
    const raw = new Uint8Array(80).fill(0)
    const compressed = deflateRawSync(raw)
    const name = Buffer.from('zeros.bin')
    const u16 = (n: number) => {
      const b = Buffer.alloc(2)
      b.writeUInt16LE(n)
      return b
    }
    const u32 = (n: number) => {
      const b = Buffer.alloc(4)
      b.writeUInt32LE(n)
      return b
    }
    const local = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(8),
      u16(0),
      u16(0),
      u32(0),
      u32(compressed.length),
      u32(raw.length),
      u16(name.length),
      u16(0),
      name,
      compressed,
    ])
    const central = Buffer.concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(8),
      u16(0),
      u16(0),
      u32(0),
      u32(compressed.length),
      u32(raw.length),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(0),
      name,
    ])
    const end = Buffer.concat([
      u32(0x06054b50),
      u16(0),
      u16(0),
      u16(1),
      u16(1),
      u32(central.length),
      u32(local.length),
      u16(0),
    ])
    const zip = Buffer.concat([local, central, end])
    const res = await postZip(zip)
    const body = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.equal(body.error?.code, 'zip_ratio_too_high')
    assert.equal(upstreamHits, 0)
  })
})
