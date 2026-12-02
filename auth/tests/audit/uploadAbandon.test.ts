import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createMemoryUploadIntentStore,
  parseUploadAuditKey,
  rememberUploadIntent,
  uploadAuditKey,
} from '../../src/packages/audit/lib/chunkedUploadAudit.js'
import {
  UPLOAD_ABANDONED_FAILURE_CLASS,
  abandonOutcomeDetail,
  isUploadExpired,
  sweepAbandonedUploads,
} from '../../src/packages/audit/lib/uploadAbandon.js'
import { EMPTY_AUDIT_CHANGE } from '../../src/packages/audit/change.js'
import { fakeClock } from '../../src/packages/shared/lib/clock.js'

/**
 * Seam: abandon TTL expiry (#171 / Q18).
 * Catches: expired open Intent → abandoned Outcome + chunk cleanup; injectable time.
 * Misses: production oxen DELETE shape; Postgres multi-instance store.
 */
describe('isUploadExpired / abandonOutcomeDetail (#171)', () => {
  it('expires when openedAt + ttl <= now', () => {
    assert.equal(isUploadExpired(1000, 1000 + 60_000, 60_000), true)
    assert.equal(isUploadExpired(1000, 1000 + 59_999, 60_000), false)
  })

  it('carries failure_class transfer.upload_abandoned', () => {
    const detail = abandonOutcomeDetail({
      uploadId: 'v1',
      openedAt: 1,
      abandonedAt: 2,
      chunks: 'cleaned',
    })
    assert.equal(detail.failure_class, UPLOAD_ABANDONED_FAILURE_CLASS)
    assert.equal(detail.upload_id, 'v1')
    assert.equal(detail.chunks, 'cleaned')
  })
})

describe('sweepAbandonedUploads (#171)', () => {
  it('writes abandoned Outcome linked to Intent and cleans orphan chunks', async () => {
    const clock = fakeClock(1_000_000)
    const store = createMemoryUploadIntentStore()
    const key = uploadAuditKey('n', 'r', 'vabandon1')
    await rememberUploadIntent(key, 'intent-abandon', store, {
      openedAt: clock.now(),
    })
    clock.advance(60_000)

    const outcomes: Array<{ intentId: string; status: number; detail: Record<string, unknown> }> =
      []
    const cleaned: string[] = []

    const result = await sweepAbandonedUploads({
      store,
      now: () => clock.now(),
      ttlMs: 60_000,
      appendOutcome: async (intentId, partial) => {
        outcomes.push({
          intentId,
          status: partial.status,
          detail: (partial.detail ?? {}) as Record<string, unknown>,
        })
        return { id: 'out-1' } as never
      },
      cleanupChunks: async (ref) => {
        cleaned.push(`${ref.namespace}/${ref.repo}/${ref.uploadId}`)
        return 'cleaned'
      },
      systemActor: { sub: 'system', iss: 'mice', email: 'system@mice', name: 'Mice' },
    })

    assert.equal(result.abandoned, 1)
    assert.equal(result.cleaned, 1)
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0]!.intentId, 'intent-abandon')
    assert.equal(outcomes[0]!.status, 410)
    assert.equal(outcomes[0]!.detail.failure_class, UPLOAD_ABANDONED_FAILURE_CLASS)
    assert.deepEqual(cleaned, ['n/r/vabandon1'])
    assert.equal(parseUploadAuditKey(key)?.uploadId, 'vabandon1')

    // Store entry consumed — second sweep is a no-op.
    const again = await sweepAbandonedUploads({
      store,
      now: () => clock.now(),
      ttlMs: 60_000,
      appendOutcome: async () => null,
      cleanupChunks: async () => 'missing',
      systemActor: { sub: 'system', iss: 'mice', email: 'system@mice', name: 'Mice' },
    })
    assert.equal(again.abandoned, 0)
  })

  it('does not abandon uploads still inside the TTL', async () => {
    const clock = fakeClock(5_000)
    const store = createMemoryUploadIntentStore()
    await rememberUploadIntent(uploadAuditKey('n', 'r', 'vfresh'), 'intent-fresh', store, {
      openedAt: clock.now(),
    })
    clock.advance(10_000)
    const result = await sweepAbandonedUploads({
      store,
      now: () => clock.now(),
      ttlMs: 60_000,
      appendOutcome: async () => {
        throw new Error('should not Outcome')
      },
      cleanupChunks: async () => {
        throw new Error('should not cleanup')
      },
      systemActor: { sub: 'system', iss: 'mice', email: 'system@mice', name: 'Mice' },
    })
    assert.equal(result.abandoned, 0)
    assert.equal(EMPTY_AUDIT_CHANGE.before, null)
  })
})
