import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { hashFileForUpload, xxh128File } from './hash.ts'

describe('xxh128File progress', () => {
  it('reports byte progress while hashing so the UI can paint a bar', async () => {
    const bytes = new Uint8Array(6 * 1024 * 1024)
    bytes.fill(7)
    const file = new File([bytes], 'chunky.bin', { type: 'application/octet-stream' })
    const samples: Array<{ read: number; total: number }> = []
    const digest = await xxh128File(file, (read, total) => {
      samples.push({ read, total })
    })
    assert.ok(digest.length > 0)
    assert.ok(samples.length >= 2, `expected multiple progress samples, got ${samples.length}`)
    assert.equal(samples[0]?.read, 0)
    assert.equal(samples[0]?.total, file.size)
    assert.equal(samples.at(-1)?.read, file.size)
    assert.ok(samples.some((s) => s.read > 0 && s.read < file.size))
  })

  it('aborts mid-hash when the signal fires', async () => {
    const bytes = new Uint8Array(12 * 1024 * 1024)
    const file = new File([bytes], 'abort.bin')
    const ac = new AbortController()
    let calls = 0
    await assert.rejects(
      () =>
        xxh128File(
          file,
          () => {
            calls += 1
            if (calls >= 2) ac.abort()
          },
          ac.signal,
        ),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    )
  })
})

describe('hashFileForUpload (#168)', () => {
  it('returns XXH version id and matching SHA-256 claim in one pass', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5])
    const file = new File([bytes], 'claim.bin')
    const expectedSha = createHash('sha256').update(bytes).digest('hex')
    const { versionId, sha256 } = await hashFileForUpload(file)
    assert.ok(versionId.length > 0)
    assert.equal(sha256, expectedSha)
  })
})
