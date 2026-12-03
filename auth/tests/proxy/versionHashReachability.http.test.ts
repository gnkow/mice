import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: QUERY + GET /versions/{hash} refuse hashes not in the named repo (#185 / Q22).
 * Catches: cross-repo 403 before upstream; same-repo still streams.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { ensureRepository } = await import('../../src/packages/authz/index.js')
const { readRepository } = await import('../../src/packages/authz/stores.js')

const reader = iso.person('hash-reach-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'pubns', 'none')).ok, true)
assert.equal((await createNamespaceAuthz(iso.admin, 'secns', 'none')).ok, true)
await setRepoCollaborator('pubns', 'public', reader, 'read')
await setRepoCollaborator('secns', 'secret', reader, 'read')
assert.ok(await ensureRepository('pubns', 'public'))
assert.ok(await ensureRepository('secns', 'secret'))

const PUBLIC_HASH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SECRET_HASH = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

let restoreUpstream: () => void = () => {}
let downloadHits = 0
/** Hashes oxen metadata reports as present for a physical repo id. */
const reachableByRepo = new Map<string, Set<string>>()

beforeEach(async () => {
  downloadHits = 0
  const pub = await readRepository('pubns', 'public')
  const sec = await readRepository('secns', 'secret')
  assert.ok(pub && sec)
  reachableByRepo.clear()
  reachableByRepo.set(pub.id, new Set([PUBLIC_HASH]))
  reachableByRepo.set(sec.id, new Set([SECRET_HASH]))

  restoreUpstream = setUpstreamFetch(async (url) => {
    const u = String(url)
    const meta = u.match(/\/api\/repos\/[^/]+\/([^/]+)\/versions\/([^/]+)\/metadata$/)
    if (meta) {
      const repoId = decodeURIComponent(meta[1]!)
      const hash = decodeURIComponent(meta[2]!)
      const ok = reachableByRepo.get(repoId)?.has(hash) === true
      return new Response(
        JSON.stringify(
          ok
            ? { status: 'success', version: { hash, size: 1 } }
            : { status: 'error', status_message: 'resource_not_found' },
        ),
        { status: ok ? 200 : 404, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.includes('/versions') && !u.includes('/metadata')) {
      downloadHits += 1
      return new Response(gzipSync(Buffer.from('ok')), {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      })
    }
    return new Response('not mocked', { status: 500 })
  })
})
afterEach(() => restoreUpstream())

function appFor(user: typeof reader) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

function hashBody(hashes: string[]): Uint8Array {
  return gzipSync(Buffer.from(hashes.map((h) => `${h}\n`).join('')))
}

describe('version hash reachability HTTP (#185)', () => {
  it('refuses a hash that belongs only to another repository', async () => {
    const hitsBefore = downloadHits
    const res = await appFor(reader).request('/api/repos/pubns/public/versions', {
      method: 'QUERY',
      headers: {
        ...(await iso.sessionHeaders(reader)),
        'content-type': 'application/gzip',
        accept: 'application/gzip',
      },
      body: hashBody([SECRET_HASH]),
    })
    const body = (await res.json()) as { error?: { code?: string; hash?: string } }
    assert.equal(res.status, 403, JSON.stringify(body))
    assert.equal(body.error?.code, 'hash_not_in_repository')
    assert.equal(body.error?.hash, SECRET_HASH)
    assert.equal(downloadHits, hitsBefore)
  })

  it('streams when every hash is reachable from the named repository', async () => {
    const res = await appFor(reader).request('/api/repos/pubns/public/versions', {
      method: 'QUERY',
      headers: {
        ...(await iso.sessionHeaders(reader)),
        'content-type': 'application/gzip',
        accept: 'application/gzip',
      },
      body: hashBody([PUBLIC_HASH]),
    })
    assert.equal(res.status, 200, await res.text())
    assert.equal(downloadHits, 1)
  })

  it('refuses GET /versions/{hash} when the hash is only in another repo', async () => {
    const hitsBefore = downloadHits
    const res = await appFor(reader).request(
      `/api/repos/pubns/public/versions/${SECRET_HASH}`,
      {
        method: 'GET',
        headers: await iso.sessionHeaders(reader),
      },
    )
    const body = (await res.json()) as { error?: { code?: string; hash?: string } }
    assert.equal(res.status, 403, JSON.stringify(body))
    assert.equal(body.error?.code, 'hash_not_in_repository')
    assert.equal(body.error?.hash, SECRET_HASH)
    assert.equal(downloadHits, hitsBefore)
  })

  it('allows GET /versions/{hash} when the hash is in the named repo', async () => {
    const res = await appFor(reader).request(
      `/api/repos/pubns/public/versions/${PUBLIC_HASH}`,
      {
        method: 'GET',
        headers: await iso.sessionHeaders(reader),
      },
    )
    assert.equal(res.status, 200, await res.text())
    assert.equal(downloadHits, 1)
  })
})
