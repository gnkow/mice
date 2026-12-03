import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  exceedsLimit,
  parseDeclaredUploadSize,
  tighterLimit,
} from '../../src/packages/audit/lib/uploadQuota.js'
import {
  commitUploadQuota,
  namespaceQuotaUsedBytes,
  releaseUploadQuota,
  reserveUploadQuota,
  sweepExpiredUploadQuota,
} from '../../src/packages/audit/lib/uploadQuotaStore.js'
import {
  productDefaultTransferLimits,
  setTransferLimits,
} from '../../src/packages/audit/lib/transferLimits.js'
import { createNamespaceAuthz } from '../../src/packages/authz/lib/authzNamespaceStore.js'
import { ensureRepository } from '../../src/packages/authz/index.js'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { preparePrincipal } from '../../src/packages/authz/lib/authz.js'

/**
 * Seam: declared size + NS/REPO admit (#183).
 * Catches: max bytes, concurrent, storage refuse; commit/release; expiry.
 * Misses: proxy HTTP + Settings routes.
 */
const iso = isolatedAuth()
await preparePrincipal(iso.admin)
assert.equal((await createNamespaceAuthz(iso.admin, 'quns', 'none')).ok, true)
const ensured = await ensureRepository('quns', 'r')
assert.ok(ensured)
const namespaceId = ensured.namespaceId
const repositoryId = ensured.id

const unlimited = {
  ...productDefaultTransferLimits(),
  updatedAt: new Date().toISOString(),
  usingDefaults: true,
}

describe('uploadQuota helpers (#183)', () => {
  it('requires a non-negative integer size', () => {
    assert.equal(parseDeclaredUploadSize({ size: 12 }).ok, true)
    assert.equal(parseDeclaredUploadSize({}).ok, false)
    assert.equal(parseDeclaredUploadSize({ size: -1 }).ok, false)
  })

  it('tighterLimit and exceedsLimit honor null/0', () => {
    assert.equal(tighterLimit(null, null), null)
    assert.equal(tighterLimit(100, null), 100)
    assert.equal(tighterLimit(100, 40), 40)
    assert.equal(tighterLimit(0, 40), 0)
    assert.equal(exceedsLimit(1, null), false)
    assert.equal(exceedsLimit(0, 0), false)
    assert.equal(exceedsLimit(1, 0), true)
    assert.equal(exceedsLimit(50, 40), true)
  })
})

describe('uploadQuotaStore reservation (#183)', () => {
  it('refuses over max upload bytes, concurrent, and storage quota', async () => {
    const tooLarge = await reserveUploadQuota({
      namespaceId,
      repositoryId,
      uploadId: 'u-big',
      reservedBytes: 200,
      limits: { ...unlimited, nsMaxUploadBytes: 100 },
    })
    assert.equal(tooLarge.ok, false)
    if (!tooLarge.ok) assert.equal(tooLarge.code, 'upload_too_large')

    await setTransferLimits({
      ...productDefaultTransferLimits(),
      nsMaxConcurrentUploads: 1,
      repoMaxConcurrentUploads: 1,
      nsStorageQuotaBytes: 100,
    })

    const first = await reserveUploadQuota({
      namespaceId,
      repositoryId,
      uploadId: 'u-a',
      reservedBytes: 40,
      limits: {
        ...unlimited,
        nsMaxConcurrentUploads: 1,
        repoMaxConcurrentUploads: 1,
        nsStorageQuotaBytes: 100,
      },
    })
    assert.equal(first.ok, true)
    assert.equal(await namespaceQuotaUsedBytes(namespaceId), 40)

    const concurrent = await reserveUploadQuota({
      namespaceId,
      repositoryId,
      uploadId: 'u-b',
      reservedBytes: 10,
      limits: {
        ...unlimited,
        nsMaxConcurrentUploads: 1,
        repoMaxConcurrentUploads: 1,
        nsStorageQuotaBytes: 100,
      },
    })
    assert.equal(concurrent.ok, false)
    if (!concurrent.ok) assert.equal(concurrent.code, 'concurrent_uploads_exceeded')

    assert.equal(await commitUploadQuota({ repositoryId, uploadId: 'u-a' }), true)

    const over = await reserveUploadQuota({
      namespaceId,
      repositoryId,
      uploadId: 'u-c',
      reservedBytes: 70,
      limits: {
        ...unlimited,
        nsMaxConcurrentUploads: 5,
        repoMaxConcurrentUploads: 5,
        nsStorageQuotaBytes: 100,
      },
    })
    assert.equal(over.ok, false)
    if (!over.ok) {
      assert.equal(over.code, 'storage_quota_exceeded')
      assert.equal(over.usedBytes, 40)
    }

    const second = await reserveUploadQuota({
      namespaceId,
      repositoryId,
      uploadId: 'u-d',
      reservedBytes: 50,
      limits: {
        ...unlimited,
        nsStorageQuotaBytes: 100,
      },
    })
    assert.equal(second.ok, true)
    assert.equal(await releaseUploadQuota({ repositoryId, uploadId: 'u-d' }), true)
    assert.equal(await namespaceQuotaUsedBytes(namespaceId), 40)
  })

  it('abandons expired reserved rows', async () => {
    const now = Date.parse('2026-12-03T10:00:00.000Z')
    const reserved = await reserveUploadQuota({
      namespaceId,
      repositoryId,
      uploadId: 'u-exp',
      reservedBytes: 5,
      limits: unlimited,
      now,
      ttlMs: 1_000,
    })
    assert.equal(reserved.ok, true)
    assert.equal(await namespaceQuotaUsedBytes(namespaceId), 45)

    const n = await sweepExpiredUploadQuota(now + 2_000)
    assert.ok(n >= 1)
    assert.equal(await namespaceQuotaUsedBytes(namespaceId), 40)
  })
})
