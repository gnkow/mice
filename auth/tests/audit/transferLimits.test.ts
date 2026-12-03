import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  getTransferLimits,
  normalizeTransferLimitsBody,
  parseConcurrentEnv,
  parseOptionalByteEnv,
  productDefaultTransferLimits,
  resetTransferLimitsToDefaults,
  seedTransferLimitsFromEnv,
  setTransferLimits,
} from '../../src/packages/audit/lib/transferLimits.js'

/**
 * Seam: instance transfer-limits Settings singleton (#183).
 * Catches: env seed once; reset to product defaults; body normalize.
 */
describe('transferLimits seed/normalize (#183)', () => {
  it('parses optional byte and concurrent env', () => {
    assert.equal(parseOptionalByteEnv(undefined), null)
    assert.equal(parseOptionalByteEnv(''), null)
    assert.equal(parseOptionalByteEnv('100'), 100)
    assert.equal(parseOptionalByteEnv('nope'), null)
    assert.equal(parseConcurrentEnv(undefined), 5)
    assert.equal(parseConcurrentEnv('0'), 0)
    assert.equal(parseConcurrentEnv('bad'), 5)
  })

  it('seeds from env then get/set/reset', async () => {
    const seeded = seedTransferLimitsFromEnv({
      NS_STORAGE_QUOTA_BYTES: '1000',
      NS_MAX_CONCURRENT_UPLOADS: '3',
    })
    assert.equal(seeded.nsStorageQuotaBytes, 1000)
    assert.equal(seeded.nsMaxConcurrentUploads, 3)
    assert.equal(seeded.repoMaxConcurrentUploads, 5)

    const first = await getTransferLimits()
    assert.equal(typeof first.updatedAt, 'string')
    assert.equal(first.nsMaxConcurrentUploads >= 0, true)

    const updated = await setTransferLimits({
      ...productDefaultTransferLimits(),
      nsStorageQuotaBytes: 50,
      nsMaxConcurrentUploads: 2,
      repoMaxConcurrentUploads: 2,
    })
    assert.equal(updated.nsStorageQuotaBytes, 50)
    assert.equal(updated.usingDefaults, false)

    const again = await getTransferLimits()
    assert.equal(again.nsStorageQuotaBytes, 50)

    const reset = await resetTransferLimitsToDefaults()
    assert.equal(reset.nsStorageQuotaBytes, null)
    assert.equal(reset.nsMaxConcurrentUploads, 5)
    assert.equal(reset.usingDefaults, true)
  })

  it('normalizes Settings body including zip unpack caps', () => {
    const ok = normalizeTransferLimitsBody({
      nsStorageQuotaBytes: null,
      repoStorageQuotaBytes: 0,
      nsMaxConcurrentUploads: 5,
      repoMaxConcurrentUploads: 5,
      nsMaxUploadBytes: 10,
      repoMaxUploadBytes: null,
      zipMaxUncompressedBytes: 1024,
      zipMaxRatio: 50,
      zipMaxEntries: 100,
      zipMaxDepth: 8,
    })
    assert.ok(!('error' in ok))
    if (!('error' in ok)) {
      assert.equal(ok.repoStorageQuotaBytes, 0)
      assert.equal(ok.nsMaxUploadBytes, 10)
      assert.equal(ok.zipMaxEntries, 100)
      assert.equal(ok.zipMaxDepth, 8)
    }
    const bad = normalizeTransferLimitsBody({ nsStorageQuotaBytes: -1 })
    assert.ok('error' in bad)
    const badZip = normalizeTransferLimitsBody({
      ...productDefaultTransferLimits(),
      zipMaxRatio: 0,
    })
    assert.ok('error' in badZip)
  })

  it('seeds zip unpack caps from TRANSFER_ZIP_* env', () => {
    const seeded = seedTransferLimitsFromEnv({
      TRANSFER_ZIP_MAX_UNCOMPRESSED_BYTES: '1234',
      TRANSFER_ZIP_MAX_RATIO: '7',
      TRANSFER_ZIP_MAX_ENTRIES: '9',
      TRANSFER_ZIP_MAX_DEPTH: '4',
    })
    assert.equal(seeded.zipMaxUncompressedBytes, 1234)
    assert.equal(seeded.zipMaxRatio, 7)
    assert.equal(seeded.zipMaxEntries, 9)
    assert.equal(seeded.zipMaxDepth, 4)
  })
})
