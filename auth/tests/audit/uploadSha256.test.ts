import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  parseClientSha256Claim,
  sha256HexOf,
  verifyUploadSha256AtComplete,
} from '../../src/packages/audit/lib/uploadSha256.js'

/**
 * Seam: SHA-256 claim parse + verify-at-complete (#168).
 * Catches: accept sha256/sha_256; reject bad claims; match/mismatch/skip/unread.
 * Misses: oxen QUERY adapter; proxy wiring; mismatch admin notify (#169).
 */
describe('parseClientSha256Claim (#168)', () => {
  const good = 'a'.repeat(64)

  it('accepts sha256 or sha_256 hex claims', () => {
    assert.deepEqual(parseClientSha256Claim({ sha256: good }), { ok: true, claim: good })
    assert.deepEqual(parseClientSha256Claim({ sha_256: good.toUpperCase() }), {
      ok: true,
      claim: good,
    })
  })

  it('treats missing claim as null (legacy clients)', () => {
    assert.deepEqual(parseClientSha256Claim({}), { ok: true, claim: null })
    assert.deepEqual(parseClientSha256Claim(null), { ok: true, claim: null })
  })

  it('rejects non-hex or wrong-length claims', () => {
    assert.equal(parseClientSha256Claim({ sha256: 'deadbeef' }).ok, false)
    assert.equal(parseClientSha256Claim({ sha256: 12 }).ok, false)
  })
})

describe('verifyUploadSha256AtComplete (#168)', () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  const digest = createHash('sha256').update(bytes).digest('hex')

  it('skips when create recorded no claim', async () => {
    const result = await verifyUploadSha256AtComplete({
      claim: undefined,
      namespace: 'n',
      repo: 'r',
      uploadId: 'v1',
      readBlob: async () => bytes,
    })
    assert.deepEqual(result, { status: 'skipped' })
  })

  it('verifies a matching claim against streamed storage bytes', async () => {
    const result = await verifyUploadSha256AtComplete({
      claim: digest,
      namespace: 'n',
      repo: 'r',
      uploadId: 'v1',
      readBlob: async () => bytes,
    })
    assert.deepEqual(result, { status: 'verified', digest })
  })

  it('reports mismatch without inventing a digest', async () => {
    const result = await verifyUploadSha256AtComplete({
      claim: 'b'.repeat(64),
      namespace: 'n',
      repo: 'r',
      uploadId: 'v1',
      readBlob: async () => bytes,
    })
    assert.deepEqual(result, { status: 'mismatch', digest, claim: 'b'.repeat(64) })
  })

  it('reports unread when storage cannot be streamed', async () => {
    const claim = 'c'.repeat(64)
    const result = await verifyUploadSha256AtComplete({
      claim,
      namespace: 'n',
      repo: 'r',
      uploadId: 'v1',
      readBlob: async () => null,
    })
    assert.deepEqual(result, { status: 'unread', claim })
  })

  it('hashes a ReadableStream the same as a buffer', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    assert.equal(await sha256HexOf(stream), digest)
  })
})
