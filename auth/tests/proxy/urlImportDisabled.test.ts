import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth, regulatedMutationHeaders } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: proxy URL-import disable (#161).
 * Catches: clear disabled refuse for every role; zip/upload path not treated as URL import.
 * Misses: UI removal (Phase 2).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')

const writer = iso.person('uid-writer')
const reader = iso.person('uid-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'uid', 'none')).ok, true)
await setRepoCollaborator('uid', 'r', writer, 'write')
await setRepoCollaborator('uid', 'r', reader, 'read')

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
    return new Response('{"status":"ok","commit":{"id":"should-not-land"}}', {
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

async function postImport(user: typeof writer, path: string) {
  const body = {
    download_url: 'https://example.com/data.csv',
    message: 'import for test',
  }
  const signed = await regulatedMutationHeaders(user, {
    method: 'POST',
    path,
    body,
    reason: 'Attempt URL import while disabled',
  })
  return appFor(user).request(path, {
    method: 'POST',
    headers: {
      ...(await iso.sessionHeaders(user)),
      ...signed,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

describe('URL import disabled (#161)', () => {
  for (const [label, user] of [
    ['writer', writer],
    ['reader', reader],
    ['admin', iso.admin],
  ] as const) {
    it(`refuses URL import for ${label} with url_import_disabled and never hits upstream`, async () => {
      const res = await postImport(user, '/api/repos/uid/r/import/main/data.csv')
      assert.equal(res.status, 403)
      const body = (await res.json()) as {
        error?: { code?: string; detail?: string }
      }
      assert.equal(body.error?.code, 'url_import_disabled')
      assert.match(String(body.error?.detail ?? ''), /URL import is disabled/i)
      assert.equal(upstreamHits, 0)
    })
  }

  it('does not treat zip import/upload as URL import (proxies as import.zip)', async () => {
    const res = await postImport(writer, '/api/repos/uid/r/import/upload/wip/dir')
    // Not url_import_disabled — Write floor allows the request through to oxen.
    assert.equal(res.status, 200)
    assert.equal(upstreamHits, 1)
    const body = (await res.json()) as { error?: { code?: string } }
    assert.notEqual(body.error?.code, 'url_import_disabled')
  })
})
