import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  HASH_MISMATCH_FAILURE_CLASS,
  alertUploadHashMismatch,
  hashMismatchNotification,
  hashMismatchOutcomeDetail,
  initUploadHashMismatchAlert,
} from '../../src/packages/audit/lib/uploadHashMismatch.js'

/**
 * Seam: hash-mismatch failure class + admin notify (#169).
 * Catches: Outcome detail shape; notification to admins; no override wording.
 * Misses: proxy pre-complete refuse wiring.
 */
describe('hashMismatchOutcomeDetail (#169)', () => {
  it('carries failure_class integrity.hash_mismatch with both digests', () => {
    const detail = hashMismatchOutcomeDetail({
      digest: 'a'.repeat(64),
      claim: 'b'.repeat(64),
      uploadId: 'v1',
    })
    assert.equal(detail.failure_class, HASH_MISMATCH_FAILURE_CLASS)
    assert.equal(detail.sha256_ok, false)
    assert.equal(detail.upload_id, 'v1')
  })
})

describe('alertUploadHashMismatch (#169)', () => {
  it('notifies listed admins and never offers an override', async () => {
    const sent: unknown[] = []
    initUploadHashMismatchAlert({
      listAdmins: async () => [{ iss: 'iss', sub: 'admin-1' }],
      notify: async (event) => {
        sent.push(event)
      },
      now: () => Date.parse('2026-12-01T12:00:00.000Z'),
    })
    await alertUploadHashMismatch({
      namespace: 'n',
      repo: 'r',
      uploadId: 'vdeadbeef',
      claim: 'c'.repeat(64),
      digest: 'd'.repeat(64),
    })
    assert.equal(sent.length, 1)
    const event = sent[0] as ReturnType<typeof hashMismatchNotification>
    assert.equal(event.category, 'security')
    assert.equal(event.recipients[0]?.sub, 'admin-1')
    assert.match(event.summary, /no override/i)
    assert.match(event.summary, /SHA-256 mismatch/)
  })
})
