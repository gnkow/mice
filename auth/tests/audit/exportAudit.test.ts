import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  alertBulkExport,
  bulkExportNotification,
  decideExportAlerts,
  exportAlertThresholds,
  exportAuditDetail,
  initExportAlert,
  recordExportRate,
  resetExportRateWindow,
} from '../../src/packages/audit/lib/exportAudit.js'

/**
 * Seam: export audit detail + size/rate alerts (#180).
 * Catches: detail shape; threshold decisions; admin notify.
 * Misses: proxy wiring (see exportAudit.http.test).
 */
afterEach(() => resetExportRateWindow())

describe('exportAuditDetail (#180)', () => {
  it('carries size_bytes and manifest_digest', () => {
    const detail = exportAuditDetail({
      pin: 'a'.repeat(32),
      sizeBytes: 4096,
      manifestDigest: 'b'.repeat(64),
      fileCount: 3,
      omittedCount: 0,
      fromBranch: 'main',
    })
    assert.equal(detail.size_bytes, 4096)
    assert.equal(detail.manifest_digest, 'b'.repeat(64))
    assert.equal(detail.from_branch, 'main')
  })
})

describe('decideExportAlerts (#180)', () => {
  it('trips size and rate independently', () => {
    const thresholds = { sizeBytes: 100, rateCount: 2, rateWindowMs: 60_000 }
    assert.deepEqual(
      decideExportAlerts({ sizeBytes: 100, rateHits: 1, thresholds }),
      { alertSize: true, alertRate: false },
    )
    assert.deepEqual(
      decideExportAlerts({ sizeBytes: 50, rateHits: 2, thresholds }),
      { alertSize: false, alertRate: true },
    )
  })

  it('reads thresholds from env', () => {
    const t = exportAlertThresholds({
      EXPORT_ALERT_SIZE_BYTES: '10',
      EXPORT_ALERT_RATE_COUNT: '3',
      EXPORT_ALERT_RATE_WINDOW_MS: '1000',
    })
    assert.deepEqual(t, { sizeBytes: 10, rateCount: 3, rateWindowMs: 1000 })
  })
})

describe('recordExportRate (#180)', () => {
  it('counts hits inside the window', () => {
    const t0 = 1_000_000
    assert.equal(recordExportRate({ actorKey: 'a', at: t0, windowMs: 1000 }), 1)
    assert.equal(recordExportRate({ actorKey: 'a', at: t0 + 100, windowMs: 1000 }), 2)
    assert.equal(recordExportRate({ actorKey: 'a', at: t0 + 2000, windowMs: 1000 }), 1)
  })
})

describe('alertBulkExport (#180)', () => {
  it('notifies admins when size or rate trips', async () => {
    const sent: unknown[] = []
    initExportAlert({
      listAdmins: async () => [{ iss: 'iss', sub: 'admin-1' }],
      notify: async (event) => {
        sent.push(event)
      },
      now: () => Date.parse('2026-12-02T12:00:00.000Z'),
    })
    await alertBulkExport({
      namespace: 'n',
      repo: 'r',
      pin: 'c'.repeat(32),
      sizeBytes: 999,
      rateHits: 5,
      alertSize: true,
      alertRate: false,
    })
    assert.equal(sent.length, 1)
    const event = sent[0] as ReturnType<typeof bulkExportNotification>
    assert.equal(event.category, 'security')
    assert.match(event.summary, /size 999/)
  })
})
