import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  FILESYSTEM_QUOTA_EXCEEDED,
  assertOxenVolumeCapacity,
  filesystemQuotaDecision,
  resetOxenFreeSpaceProbe,
  useOxenFreeSpaceProbe,
} from '../../src/packages/audit/lib/oxenFsBackstop.js'

/**
 * Seam: oxen volume free-space backstop (#184 / Q13).
 * Catches: refuse when free < declared; skip when path unset; no boot-time reserved size.
 * Misses: proxy HTTP wiring.
 */
describe('oxenFsBackstop (#184)', () => {
  afterEach(() => {
    resetOxenFreeSpaceProbe()
    delete process.env.OXEN_DATA_DIR
  })

  it('refuses when requested bytes exceed available free space', () => {
    const refuse = filesystemQuotaDecision(50, 40)
    assert.equal(refuse.ok, false)
    if (!refuse.ok) {
      assert.equal(refuse.code, FILESYSTEM_QUOTA_EXCEEDED)
      assert.equal(refuse.availableBytes, 40)
      assert.equal(refuse.requestedBytes, 50)
    }
    assert.equal(filesystemQuotaDecision(40, 40).ok, true)
    assert.equal(filesystemQuotaDecision(0, 0).ok, true)
  })

  it('skips when OXEN_DATA_DIR is unset (no reserved size at boot)', async () => {
    delete process.env.OXEN_DATA_DIR
    const result = await assertOxenVolumeCapacity(10_000)
    assert.deepEqual(result, { ok: true, skipped: true })
  })

  it('uses live free-space probe when OXEN_DATA_DIR is set', async () => {
    process.env.OXEN_DATA_DIR = '/var/oxen/data'
    useOxenFreeSpaceProbe(async () => ({ availableBytes: 100 }))
    assert.equal((await assertOxenVolumeCapacity(100)).ok, true)

    const refuse = await assertOxenVolumeCapacity(101)
    assert.equal(refuse.ok, false)
    if (!refuse.ok) {
      assert.equal(refuse.code, FILESYSTEM_QUOTA_EXCEEDED)
      assert.equal(refuse.availableBytes, 100)
      assert.equal(refuse.requestedBytes, 101)
    }
  })

  it('fails closed when the probe cannot read free space', async () => {
    process.env.OXEN_DATA_DIR = '/var/oxen/data'
    useOxenFreeSpaceProbe(async () => {
      throw new Error('statfs failed')
    })
    const result = await assertOxenVolumeCapacity(1)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, 'filesystem_unavailable')
  })
})
