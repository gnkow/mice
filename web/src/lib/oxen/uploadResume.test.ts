import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  chunkOffsetsFrom,
  clearLargeUploadCheckpoint,
  largeUploadCheckpointKey,
  loadLargeUploadCheckpoint,
  resumeOffsetFromCheckpoint,
  saveLargeUploadCheckpoint,
  type LargeUploadCheckpoint,
  type LargeUploadStorage,
} from './uploadResume.ts'

function memoryStorage(): LargeUploadStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v)
    },
    removeItem: (k) => {
      data.delete(k)
    },
  }
}

const base = {
  namespace: 'ns',
  repo: 'r',
  hash: 'abc123',
  size: 10 * 1024 * 1024,
  fileName: 'big.bin',
}

describe('large upload resume (#170)', () => {
  it('resumeOffsetFromCheckpoint starts at 0 without a checkpoint', () => {
    assert.equal(resumeOffsetFromCheckpoint(null, base.size), 0)
    assert.equal(resumeOffsetFromCheckpoint(undefined, base.size), 0)
  })

  it('resumeOffsetFromCheckpoint continues from the saved next offset', () => {
    const cp: LargeUploadCheckpoint = {
      ...base,
      nextOffset: 4 * 1024 * 1024,
      updatedAt: 1,
    }
    assert.equal(resumeOffsetFromCheckpoint(cp, base.size), 4 * 1024 * 1024)
  })

  it('resumeOffsetFromCheckpoint rejects corrupt offsets', () => {
    assert.equal(
      resumeOffsetFromCheckpoint({ ...base, nextOffset: -1, updatedAt: 1 }, base.size),
      0,
    )
    assert.equal(
      resumeOffsetFromCheckpoint(
        { ...base, nextOffset: base.size + 1, updatedAt: 1 },
        base.size,
      ),
      0,
    )
  })

  it('round-trips a checkpoint through storage', () => {
    const storage = memoryStorage()
    saveLargeUploadCheckpoint(
      { ...base, nextOffset: 8 * 1024 * 1024, updatedAt: 0 },
      storage,
    )
    const loaded = loadLargeUploadCheckpoint(base, storage)
    assert.ok(loaded)
    assert.equal(loaded.nextOffset, 8 * 1024 * 1024)
    assert.equal(loaded.fileName, 'big.bin')
    assert.ok(
      storage.data.has(
        largeUploadCheckpointKey({
          namespace: base.namespace,
          repo: base.repo,
          hash: base.hash,
          size: base.size,
        }),
      ),
    )
    clearLargeUploadCheckpoint(base, storage)
    assert.equal(loadLargeUploadCheckpoint(base, storage), null)
  })

  it('ignores a checkpoint that does not match hash or size', () => {
    const storage = memoryStorage()
    saveLargeUploadCheckpoint(
      { ...base, nextOffset: 4 * 1024 * 1024, updatedAt: 0 },
      storage,
    )
    assert.equal(
      loadLargeUploadCheckpoint({ ...base, hash: 'other' }, storage),
      null,
    )
    assert.equal(
      loadLargeUploadCheckpoint({ ...base, size: base.size + 1 }, storage),
      null,
    )
  })

  it('chunkOffsetsFrom continues after an interrupt mid-file', () => {
    const chunk = 4 * 1024 * 1024
    const size = 10 * 1024 * 1024
    assert.deepEqual(chunkOffsetsFrom(0, size, chunk), [0, chunk, 2 * chunk])
    // Kill after first chunk succeeded → resume at 4 MiB (two PUTs left).
    assert.deepEqual(chunkOffsetsFrom(chunk, size, chunk), [chunk, 2 * chunk])
    assert.deepEqual(chunkOffsetsFrom(size, size, chunk), [])
  })
})
