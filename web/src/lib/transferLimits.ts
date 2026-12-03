/** Instance transfer-limit Settings helpers (#183). Bytes in API; UI may use MiB/GiB. */

export type TransferLimits = {
  nsStorageQuotaBytes: number | null
  repoStorageQuotaBytes: number | null
  nsMaxConcurrentUploads: number
  repoMaxConcurrentUploads: number
  nsMaxUploadBytes: number | null
  repoMaxUploadBytes: number | null
  zipMaxUncompressedBytes: number
  zipMaxRatio: number
  zipMaxEntries: number
  zipMaxDepth: number
  updatedAt: string
  usingDefaults: boolean
}

export type ByteUnit = 'B' | 'MiB' | 'GiB'

const UNIT_FACTOR: Record<ByteUnit, number> = {
  B: 1,
  MiB: 1024 * 1024,
  GiB: 1024 * 1024 * 1024,
}

/** Pick a display unit for a stored byte value (null → GiB). */
export function preferUnit(bytes: number | null): ByteUnit {
  if (bytes == null || bytes === 0) return 'GiB'
  if (bytes % (1024 * 1024 * 1024) === 0) return 'GiB'
  if (bytes % (1024 * 1024) === 0) return 'MiB'
  return 'B'
}

export function bytesToDisplay(bytes: number | null, unit: ByteUnit): string {
  if (bytes == null) return ''
  const n = bytes / UNIT_FACTOR[unit]
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(6)))
}

/** Empty → null (unlimited); otherwise integer display × unit → bytes. */
export function displayToBytes(
  raw: string,
  unit: ByteUnit,
): { ok: true; bytes: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, bytes: null }
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    return { ok: false, error: 'Enter a non-negative integer, or leave empty for unlimited' }
  }
  const bytes = n * UNIT_FACTOR[unit]
  if (!Number.isSafeInteger(bytes)) {
    return { ok: false, error: 'Value is too large' }
  }
  return { ok: true, bytes }
}

export function parseConcurrentField(
  raw: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim()
  const n = Number(trimmed)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    return { ok: false, error: 'Concurrent uploads must be a non-negative integer' }
  }
  return { ok: true, value: n }
}

/** Positive integer ≥ 1 for zip unpack caps (required; no empty/unlimited). */
export function parsePositiveIntField(
  raw: string,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim()
  const n = Number(trimmed)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    return { ok: false, error: `${label} must be a positive integer` }
  }
  return { ok: true, value: n }
}
