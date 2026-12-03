import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: create claim → complete verifies SHA-256 on Outcome (#168).
 * Catches: claim accepted at create; digest recorded on Outcome; happy path only.
 * Misses: mismatch refusal (see uploadHashMismatch.http.test); real oxen QUERY tar shape.
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { listAllAuditEvents } = await import('../../src/packages/audit/lib/audit.js')
const {
  createMemoryUploadIntentStore,
  useUploadIntentStore,
} = await import('../../src/packages/audit/lib/chunkedUploadAudit.js')
const { useUploadBlobReader } = await import('../../src/packages/audit/lib/uploadSha256.js')

const writer = iso.person('sha256-upload-writer')
await preparePrincipal(iso.admin)
await preparePrincipal(writer)
await iso.grantRole(writer, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'sha256ns', 'none')).ok, true)
await setRepoCollaborator('sha256ns', 'r', writer, 'write')

const FILE = new Uint8Array([9, 8, 7, 6, 5])
const DIGEST = createHash('sha256').update(FILE).digest('hex')
const UPLOAD = 'vsha256cafe'
const CREATE = `/api/repos/sha256ns/r/versions/${UPLOAD}/create`
const CHUNK = `/api/repos/sha256ns/r/versions/${UPLOAD}/chunks?offset=0`
const COMPLETE = `/api/repos/sha256ns/r/versions/${UPLOAD}/complete`

let restoreUpstream: () => void = () => {}

beforeEach(() => {
  useUploadIntentStore(createMemoryUploadIntentStore())
  useUploadBlobReader(async () => FILE)
  restoreUpstream = setUpstreamFetch(async (_url, init) => {
    if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
    }
    return new Response(JSON.stringify({ status: 'ok', status_message: 'resource_created' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
})
afterEach(() => {
  restoreUpstream()
  useUploadBlobReader(async () => null)
})

function appFor(user: typeof writer) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

async function eventsForUpload() {
  const all = await listAllAuditEvents()
  return all.filter(
    (e) =>
      e.action === 'commit.upload' &&
      e.repo === 'r' &&
      e.detail?.upload_id === UPLOAD,
  )
}

describe('upload SHA-256 claim/verify HTTP (#168)', () => {
  it('create accepts claim; complete Outcome records verified digest', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)

    const mtime = '2024-06-15T12:00:00.000Z'
    const createRes = await app.request(CREATE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        sha256: DIGEST,
        hash: UPLOAD,
        file_name: 'f.bin',
        size: FILE.length,
        client_mtime: mtime,
      }),
    })
    assert.equal(createRes.status, 200, await createRes.text())

    const afterCreate = await eventsForUpload()
    const intents = afterCreate.filter((e) => e.phase === 'intent')
    assert.equal(intents.length, 1, JSON.stringify(afterCreate))
    assert.equal(intents[0]!.detail?.sha256_claim, DIGEST)

    const chunkRes = await app.request(CHUNK, {
      method: 'PUT',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'content-length': String(FILE.length),
      },
      body: FILE,
    })
    assert.equal(chunkRes.status, 200, await chunkRes.text())

    const completeRes = await app.request(COMPLETE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        files: [{ hash: UPLOAD, file_name: 'f.bin', num_chunks: 1 }],
      }),
    })
    assert.equal(completeRes.status, 200, await completeRes.text())

    const final = await eventsForUpload()
    const outcomes = final.filter((e) => e.phase === 'outcome')
    assert.equal(outcomes.length, 1, JSON.stringify(final))
    assert.equal(outcomes[0]!.detail?.sha256, DIGEST)
    assert.equal(outcomes[0]!.detail?.sha256_ok, true)
    assert.equal(outcomes[0]!.intent_id, intents[0]!.id)
    const manifest = outcomes[0]!.detail?.transfer_manifest as {
      schema?: string
      kind?: string
      files?: Array<{
        path?: string
        sha256?: string
        client_asserted?: { name?: string; mtime?: string }
      }>
    }
    assert.equal(manifest?.schema, 'mice.transfer_manifest.v1')
    assert.equal(manifest?.kind, 'chunked_upload')
    assert.equal(manifest?.files?.[0]?.sha256, DIGEST)
    assert.equal(manifest?.files?.[0]?.client_asserted?.name, 'f.bin')
    assert.equal(manifest?.files?.[0]?.client_asserted?.mtime, mtime)
  })

  it('refuses an invalid SHA-256 claim at create', async () => {
    const headers = await iso.sessionHeaders(writer)
    const app = appFor(writer)
    const res = await app.request(CREATE, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ sha256: 'nope' }),
    })
    assert.equal(res.status, 400, await res.text())
  })
})
