/**
 * Deep module: export audit + size/rate alerts (#180 / Q5 + Q21).
 *
 * Successful archive exports append a best-effort audit event (size + manifest
 * digest). Bulk size or rate thresholds notify instance admins via Notifications.
 */

export type ExportAlertNotifyEvent = {
  id: string
  category: 'security'
  title: string
  summary: string
  href?: string
  audience: 'personal'
  recipients: Array<{ iss: string; sub: string }>
  createdAt: string
  resource?: { namespace?: string; repo?: string; type?: string; id?: string }
}

export type ExportAuditDetail = {
  pin: string
  size_bytes: number
  manifest_digest: string
  file_count: number
  omitted_count: number
  from_branch?: string
  alert_size?: boolean
  alert_rate?: boolean
}

/** Detail fields for the export audit event. */
export function exportAuditDetail(input: {
  pin: string
  sizeBytes: number
  manifestDigest: string
  fileCount: number
  omittedCount: number
  fromBranch?: string
  alertSize?: boolean
  alertRate?: boolean
}): ExportAuditDetail {
  return {
    pin: input.pin,
    size_bytes: input.sizeBytes,
    manifest_digest: input.manifestDigest,
    file_count: input.fileCount,
    omitted_count: input.omittedCount,
    ...(input.fromBranch ? { from_branch: input.fromBranch } : {}),
    ...(input.alertSize ? { alert_size: true } : {}),
    ...(input.alertRate ? { alert_rate: true } : {}),
  }
}

export type ExportAlertThresholds = {
  /** Alert when archive Content-Length is ≥ this many bytes (0 = disable size alerts). */
  sizeBytes: number
  /** Alert when this many exports by one actor land inside the window (0 = disable). */
  rateCount: number
  /** Sliding window for rate alerts (ms). */
  rateWindowMs: number
}

/** Read thresholds from env (live process.env so tests can override). */
export function exportAlertThresholds(
  src: NodeJS.ProcessEnv = process.env,
): ExportAlertThresholds {
  return {
    sizeBytes: Number(src.EXPORT_ALERT_SIZE_BYTES ?? 100 * 1024 * 1024),
    rateCount: Number(src.EXPORT_ALERT_RATE_COUNT ?? 20),
    rateWindowMs: Number(src.EXPORT_ALERT_RATE_WINDOW_MS ?? 60 * 60 * 1000),
  }
}

const rateHits = new Map<string, number[]>()

/** Test helper: clear in-process rate windows. */
export function resetExportRateWindow(): void {
  rateHits.clear()
}

/** Record an export for rate tracking; returns hits in the current window (including this one). */
export function recordExportRate(input: {
  actorKey: string
  at: number
  windowMs: number
}): number {
  const prev = rateHits.get(input.actorKey) ?? []
  const kept = prev.filter((t) => input.at - t < input.windowMs)
  kept.push(input.at)
  rateHits.set(input.actorKey, kept)
  return kept.length
}

export function decideExportAlerts(input: {
  sizeBytes: number
  rateHits: number
  thresholds: ExportAlertThresholds
}): { alertSize: boolean; alertRate: boolean } {
  const alertSize =
    input.thresholds.sizeBytes > 0 && input.sizeBytes >= input.thresholds.sizeBytes
  const alertRate =
    input.thresholds.rateCount > 0 && input.rateHits >= input.thresholds.rateCount
  return { alertSize, alertRate }
}

export function bulkExportNotification(input: {
  at: number
  namespace: string
  repo: string
  pin: string
  sizeBytes: number
  rateHits: number
  alertSize: boolean
  alertRate: boolean
  admins: Array<{ iss: string; sub: string }>
}): ExportAlertNotifyEvent {
  const reasons: string[] = []
  if (input.alertSize) reasons.push(`size ${input.sizeBytes} bytes`)
  if (input.alertRate) reasons.push(`rate ${input.rateHits} exports in window`)
  const day = new Date(input.at).toISOString().slice(0, 10)
  return {
    id: `export-bulk:${day}:${input.namespace}/${input.repo}:${input.pin.slice(0, 12)}`,
    category: 'security',
    title: 'Bulk export alert',
    summary: `Export of ${input.namespace}/${input.repo} at Pin ${input.pin.slice(0, 12)}… exceeded ${reasons.join(' and ')}.`,
    href: '/audit?action=export',
    audience: 'personal',
    recipients: input.admins,
    createdAt: new Date(input.at).toISOString(),
    resource: {
      namespace: input.namespace,
      repo: input.repo,
      type: 'export',
      id: input.pin,
    },
  }
}

type ExportAlertDeps = {
  listAdmins: () => Promise<Array<{ iss: string; sub: string }>>
  notify: (event: ExportAlertNotifyEvent) => Promise<void>
  now?: () => number
}

let alertDeps: ExportAlertDeps | null = null

/** Boot / tests wire admin listing + notify. */
export function initExportAlert(deps: ExportAlertDeps): void {
  alertDeps = deps
}

/** Notify instance admins of a bulk export (best-effort; never throws). */
export async function alertBulkExport(input: {
  namespace: string
  repo: string
  pin: string
  sizeBytes: number
  rateHits: number
  alertSize: boolean
  alertRate: boolean
}): Promise<void> {
  if (!alertDeps) return
  if (!input.alertSize && !input.alertRate) return
  try {
    const admins = await alertDeps.listAdmins()
    if (admins.length === 0) return
    const event = bulkExportNotification({
      at: (alertDeps.now ?? Date.now)(),
      namespace: input.namespace,
      repo: input.repo,
      pin: input.pin,
      sizeBytes: input.sizeBytes,
      rateHits: input.rateHits,
      alertSize: input.alertSize,
      alertRate: input.alertRate,
      admins,
    })
    await alertDeps.notify(event)
  } catch {
    /* notify must not block the export stream */
  }
}
