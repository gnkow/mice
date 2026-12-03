import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createMemoryUploadIntentStore,
  rememberUploadIntent,
  uploadAuditKey,
  uploadIntentStore,
  useUploadIntentStore,
} from '../../src/packages/audit/lib/chunkedUploadAudit.js'
import {
  UPLOAD_CANCELED_FAILURE_CLASS,
  cancelOpenUpload,
  cancelOutcomeDetail,
} from '../../src/packages/audit/lib/uploadCancel.js'
import { fakeClock } from '../../src/packages/shared/lib/clock.js'

/**
 * Seam: user cancel closes open Intent (#189).
 * Catches: canceled Outcome + chunk cleanup; missing Intent → not_found.
 * Misses: proxy HTTP + UI Stop vs Cancel.
 */
describe('cancelOutcomeDetail (#189)', () => {
  it('carries failure_class transfer.upload_canceled', () => {
    const detail = cancelOutcomeDetail({
      uploadId: 'v1',
      openedAt: 1,
      canceledAt: 2,
      chunks: 'cleaned',
    })
    assert.equal(detail.failure_class, UPLOAD_CANCELED_FAILURE_CLASS)
    assert.equal(detail.upload_id, 'v1')
    assert.equal(detail.chunks, 'cleaned')
  })
})

describe('cancelOpenUpload (#189)', () => {
  it('writes canceled Outcome linked to Intent and cleans chunks', async () => {
    const clock = fakeClock(1_000_000)
    const store = createMemoryUploadIntentStore()
    useUploadIntentStore(store)
    const key = uploadAuditKey('n', 'r', 'vcancel1')
    await rememberUploadIntent(key, 'intent-cancel', store, { openedAt: clock.now() })

    const outcomes: Array<{ intentId: string; status: number; detail: Record<string, unknown> }> =
      []
    const cleaned: string[] = []

    const result = await cancelOpenUpload({
      namespace: 'n',
      repo: 'r',
      uploadId: 'vcancel1',
      actor: { sub: 'u1', iss: 'mice', email: 'u@mice', name: 'U' },
      via: 'session',
      deps: {
        store,
        now: () => clock.now(),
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
      },
    })

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.intentId, 'intent-cancel')
      assert.equal(result.chunks, 'cleaned')
    }
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0]!.intentId, 'intent-cancel')
    assert.equal(outcomes[0]!.status, 200)
    assert.equal(outcomes[0]!.detail.failure_class, UPLOAD_CANCELED_FAILURE_CLASS)
    assert.deepEqual(cleaned, ['n/r/vcancel1'])
    assert.equal(await uploadIntentStore().take(key), null)
  })

  it('returns not_found when no open Intent remains', async () => {
    const store = createMemoryUploadIntentStore()
    const result = await cancelOpenUpload({
      namespace: 'n',
      repo: 'r',
      uploadId: 'gone',
      actor: { sub: 'u1', iss: 'mice', email: 'u@mice', name: 'U' },
      via: 'session',
      deps: {
        store,
        now: () => 1,
        appendOutcome: async () => null,
        cleanupChunks: async () => 'missing',
      },
    })
    assert.deepEqual(result, { ok: false, code: 'not_found' })
  })
})
