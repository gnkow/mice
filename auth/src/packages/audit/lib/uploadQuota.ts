/**
 * Deep module: declared upload size + effective NS/REPO transfer limits (#183 / Q13).
 *
 * Create admits against max upload bytes, concurrent reserved sessions, and
 * stored-bytes quota (reserved + committed). Limits come from instance Settings.
 */

export type DeclaredUploadSize =
  | { ok: true; bytes: number }
  | { ok: false; error: string }

/**
 * Read declared upload size from a create body (`size` field).
 * Required non-negative finite integer (bytes).
 */
export function parseDeclaredUploadSize(body: unknown): DeclaredUploadSize {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Upload create body must be a JSON object with size' }
  }
  const raw = (body as Record<string, unknown>).size
  if (raw == null) {
    return { ok: false, error: 'Upload create requires a non-negative integer size' }
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
    return { ok: false, error: 'Upload size must be a non-negative integer byte count' }
  }
  return { ok: true, bytes: raw }
}

/**
 * Tighter of two limits: null = unlimited; 0 = hard refuse; otherwise min.
 */
export function tighterLimit(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null
  if (a == null) return b
  if (b == null) return a
  return Math.min(a, b)
}

/** True when a finite limit forbids `value` (0 blocks everything; null never blocks). */
export function exceedsLimit(value: number, limit: number | null): boolean {
  if (limit == null) return false
  return value > limit
}

export const STORAGE_QUOTA_EXCEEDED = 'storage_quota_exceeded' as const
export const UPLOAD_TOO_LARGE = 'upload_too_large' as const
export const CONCURRENT_UPLOADS_EXCEEDED = 'concurrent_uploads_exceeded' as const
