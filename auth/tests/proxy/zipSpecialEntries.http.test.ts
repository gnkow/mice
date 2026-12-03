import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'

/**
 * Seam: POST import/upload refuses special zip entries (#175).
 * Catches: symlink + path-traversal 422 with entry_class; upstream not hit.
 * Misses: absolute/case-collision HTTP (covered in unit scan); UI copy.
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

const writer = iso.person('zip-special-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'zspec', 'none')).ok, true)
await setRepoCollaborator('zspec', 'r', writer, 'write')
await setTransferLimits(productDefaultTransferLimits())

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

const ZIP_PATH = '/api/repos/zspec/r/import/upload/wip/bulk'

async function postZip(zipBytes: Uint8Array) {
  const form = new FormData()
  form.append('file', new Blob([Uint8Array.from(zipBytes)]), 't.zip')
  form.append('commit_message', 'special entry test')
  return appFor(writer).request(ZIP_PATH, {
    method: 'POST',
    headers: await iso.sessionHeaders(writer),
    body: form,
  })
}

function buildSymlinkZip(name: string, target: string): Buffer {
  const data = Buffer.from(target)
  const nameBytes = Buffer.from(name)
  const versionMadeBy = (3 << 8) | 20
  const externalAttrs = (0o120777 << 16) >>> 0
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
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(data.length),
    u32(data.length),
    u16(nameBytes.length),
    u16(0),
    nameBytes,
    data,
  ])
  const central = Buffer.concat([
    u32(0x02014b50),
    u16(versionMadeBy),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(data.length),
    u32(data.length),
    u16(nameBytes.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(externalAttrs),
    u32(0),
    nameBytes,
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
  return Buffer.concat([local, central, end])
}

describe('zip special entries HTTP (#175)', () => {
  it('refuses a symlink entry without hitting upstream', async () => {
    const res = await postZip(buildSymlinkZip('link', '/tmp/x'))
    const body = (await res.json()) as {
      status_message?: string
      error?: { code?: string; entry_class?: string; entry?: string }
    }
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.equal(body.status_message, 'unprocessable')
    assert.equal(body.error?.code, 'zip_symlink')
    assert.equal(body.error?.entry_class, 'symlink')
    assert.equal(body.error?.entry, 'link')
    assert.equal(upstreamHits, 0)
  })

  it('refuses a parent-relative path without hitting upstream', async () => {
    const zip = buildStoreZip([{ name: '../escape.txt', data: new Uint8Array([1]) }])
    const res = await postZip(zip)
    const body = (await res.json()) as {
      error?: { code?: string; entry_class?: string }
    }
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.equal(body.error?.code, 'zip_parent_path')
    assert.equal(body.error?.entry_class, 'parent_path')
    assert.equal(upstreamHits, 0)
  })
})
