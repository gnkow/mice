/**
 * Configurable caps for streaming zip unpack (#174).
 *
 * Runtime values come from instance transfer-limits Settings; this module holds
 * the decision logic and product-default numbers (kept in sync with audit
 * DEFAULT_ZIP_MAX_*).
 */

export type ZipUnpackLimits = {
  /** Max total uncompressed bytes across all file entries. */
  maxUncompressedBytes: number
  /** Max uncompressed/compressed ratio (zip-bomb detector). */
  maxRatio: number
  /** Max number of file entries (directories excluded). */
  maxEntries: number
  /** Max path depth (segments in the entry name). */
  maxDepth: number
}

/** Sensible defaults for a regulated BFF; Settings seed/reset use the same numbers. */
export const DEFAULT_ZIP_UNPACK_LIMITS: ZipUnpackLimits = {
  maxUncompressedBytes: 2 * 1024 * 1024 * 1024, // 2 GiB
  maxRatio: 100,
  maxEntries: 10_000,
  maxDepth: 32,
}

export type ZipUnpackLimitCode =
  | 'zip_too_many_entries'
  | 'zip_path_too_deep'
  | 'zip_uncompressed_too_large'
  | 'zip_ratio_too_high'
  | 'zip_malformed'
  | 'zip_symlink'
  | 'zip_absolute_path'
  | 'zip_parent_path'
  | 'zip_case_collision'

export type ZipUnpackLimitDecision =
  | { allow: true; stats: ZipUnpackScanStats }
  | {
      allow: false
      code: ZipUnpackLimitCode
      detail: string
      stats: ZipUnpackScanStats
      limit: number
      actual: number
      /** Offending entry name when a special-entry rule fired (#175). */
      entry?: string
      /** Entry class for audit/UI (#175). */
      entryClass?: 'symlink' | 'absolute_path' | 'parent_path' | 'case_collision'
    }

export type ZipUnpackScanStats = {
  entries: number
  maxDepth: number
  compressedBytes: number
  uncompressedBytes: number
}

/** Map instance Settings fields → scan caps. */
export function zipUnpackLimitsFromSettings(limits: {
  zipMaxUncompressedBytes: number
  zipMaxRatio: number
  zipMaxEntries: number
  zipMaxDepth: number
}): ZipUnpackLimits {
  return {
    maxUncompressedBytes: limits.zipMaxUncompressedBytes,
    maxRatio: limits.zipMaxRatio,
    maxEntries: limits.zipMaxEntries,
    maxDepth: limits.zipMaxDepth,
  }
}

/** Path depth: non-empty segments (trailing slash still counts folder segments). */
export function zipEntryDepth(name: string): number {
  return name.split('/').filter((s) => s.length > 0).length
}

/**
 * Decide whether scanned zip stats are within limits.
 * Pure: does not parse zip bytes.
 */
export function decideZipUnpackLimits(
  stats: ZipUnpackScanStats,
  limits: ZipUnpackLimits,
): ZipUnpackLimitDecision {
  if (stats.entries > limits.maxEntries) {
    return {
      allow: false,
      code: 'zip_too_many_entries',
      detail: `Zip has ${stats.entries} file entries; limit is ${limits.maxEntries}`,
      stats,
      limit: limits.maxEntries,
      actual: stats.entries,
    }
  }
  if (stats.maxDepth > limits.maxDepth) {
    return {
      allow: false,
      code: 'zip_path_too_deep',
      detail: `Zip entry path depth ${stats.maxDepth} exceeds limit ${limits.maxDepth}`,
      stats,
      limit: limits.maxDepth,
      actual: stats.maxDepth,
    }
  }
  if (stats.uncompressedBytes > limits.maxUncompressedBytes) {
    return {
      allow: false,
      code: 'zip_uncompressed_too_large',
      detail: `Zip uncompressed size ${stats.uncompressedBytes} exceeds limit ${limits.maxUncompressedBytes}`,
      stats,
      limit: limits.maxUncompressedBytes,
      actual: stats.uncompressedBytes,
    }
  }
  if (stats.compressedBytes > 0) {
    const ratio = stats.uncompressedBytes / stats.compressedBytes
    if (ratio > limits.maxRatio) {
      return {
        allow: false,
        code: 'zip_ratio_too_high',
        detail: `Zip compression ratio ${ratio.toFixed(1)} exceeds limit ${limits.maxRatio}`,
        stats,
        limit: limits.maxRatio,
        actual: ratio,
      }
    }
  }
  return { allow: true, stats }
}
