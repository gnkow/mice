/**
 * Deep module: HTTP byte ranges for prepared export artifacts (#182 / Q20).
 *
 * Single `bytes=` range only (no multi-range). Unsatisfiable → 416.
 */

export type BytesRange = { start: number; end: number }

export type ParseBytesRange =
  | { ok: true; range: BytesRange | null }
  | { ok: false; reason: 'invalid' | 'unsatisfiable' }

/**
 * Parse a single `Range: bytes=…` header against a known total length.
 * Returns `range: null` when the header is absent or should be ignored (e.g. empty).
 */
export function parseBytesRange(
  header: string | null | undefined,
  total: number,
): ParseBytesRange {
  if (header == null || header.trim() === '') {
    return { ok: true, range: null }
  }
  const trimmed = header.trim()
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { ok: false, reason: 'invalid' }
  }
  const spec = trimmed.slice('bytes='.length).trim()
  if (spec.includes(',')) {
    // Multi-range not supported — refuse rather than silently serving the first.
    return { ok: false, reason: 'invalid' }
  }
  if (total <= 0) {
    return { ok: false, reason: 'unsatisfiable' }
  }
  const dash = spec.indexOf('-')
  if (dash < 0) return { ok: false, reason: 'invalid' }
  const left = spec.slice(0, dash)
  const right = spec.slice(dash + 1)
  let start: number
  let end: number
  if (left === '') {
    // suffix: bytes=-N → last N bytes
    const suffix = Number(right)
    if (!Number.isInteger(suffix) || suffix <= 0) {
      return { ok: false, reason: 'invalid' }
    }
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(left)
    if (!Number.isInteger(start) || start < 0) {
      return { ok: false, reason: 'invalid' }
    }
    if (right === '') {
      end = total - 1
    } else {
      end = Number(right)
      if (!Number.isInteger(end) || end < 0) {
        return { ok: false, reason: 'invalid' }
      }
    }
  }
  if (start >= total) {
    return { ok: false, reason: 'unsatisfiable' }
  }
  if (end >= total) end = total - 1
  if (end < start) {
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true, range: { start, end } }
}

export type PreparedExportRangeResult = {
  status: 200 | 206 | 416
  body: Uint8Array
  headers: {
    'accept-ranges': 'bytes'
    'content-length': string
    'content-range'?: string
  }
}

export type PreparedExportRangePlan = {
  status: 200 | 206 | 416
  /** Inclusive byte offsets into the artifact file (ignored when status is 416). */
  start: number
  end: number
  headers: {
    'accept-ranges': 'bytes'
    'content-length': string
    'content-range'?: string
  }
}

/** Plan a Range response against a known total length (disk serve uses this). */
export function planPreparedExportRange(
  total: number,
  rangeHeader: string | null | undefined,
): PreparedExportRangePlan {
  const parsed = parseBytesRange(rangeHeader, total)
  if (!parsed.ok) {
    if (parsed.reason === 'unsatisfiable') {
      return {
        status: 416,
        start: 0,
        end: -1,
        headers: {
          'accept-ranges': 'bytes',
          'content-length': '0',
          'content-range': `bytes */${total}`,
        },
      }
    }
    return {
      status: 200,
      start: 0,
      end: Math.max(0, total - 1),
      headers: {
        'accept-ranges': 'bytes',
        'content-length': String(total),
      },
    }
  }
  if (parsed.range == null) {
    return {
      status: 200,
      start: 0,
      end: Math.max(0, total - 1),
      headers: {
        'accept-ranges': 'bytes',
        'content-length': String(total),
      },
    }
  }
  const { start, end } = parsed.range
  return {
    status: 206,
    start,
    end,
    headers: {
      'accept-ranges': 'bytes',
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${total}`,
    },
  }
}

/** Slice a prepared artifact for a Range request (or full body when no range). */
export function slicePreparedExport(
  artifact: Uint8Array,
  rangeHeader: string | null | undefined,
): PreparedExportRangeResult {
  const plan = planPreparedExportRange(artifact.byteLength, rangeHeader)
  if (plan.status === 416) {
    return { status: 416, body: new Uint8Array(0), headers: plan.headers }
  }
  const body = artifact.subarray(plan.start, plan.end + 1)
  return { status: plan.status, body, headers: plan.headers }
}
