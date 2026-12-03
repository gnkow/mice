/**
 * Streaming-minded zip unpack scan for #174 / #175.
 *
 * Walks the End of Central Directory → Central Directory for entry counts,
 * sizes, path depth, and special entries (symlink / absolute / `..` / case
 * collision); for deflated entries with a suspicious declared ratio,
 * inflateRaw against the local file data and refuse if the stream exceeds caps.
 *
 * Does not write files to disk — inflate into a size-capped sink only.
 */

import { inflateRawSync } from 'node:zlib'
import {
  decideZipUnpackLimits,
  type ZipUnpackLimitDecision,
  type ZipUnpackLimits,
  type ZipUnpackScanStats,
  zipEntryDepth,
} from './zipUnpackLimits.js'
import {
  classifyZipSpecialEntry,
  findZipCaseCollision,
  zipSpecialCode,
} from './zipSpecialEntries.js'

const SIG_EOCD = 0x06054b50
const SIG_CEN = 0x02014b50
const SIG_LOC = 0x04034b50

const METHOD_STORED = 0
const METHOD_DEFLATE = 8

type CenEntry = {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  isDir: boolean
  versionMadeBy: number
  externalAttrs: number
}

function readU16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off)
}

function readU32(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off)
}

/**
 * Find EOCD signature by scanning backwards (supports comment).
 * Returns offset of EOCD or -1.
 */
function findEocd(buf: Buffer): number {
  // EOCD is at least 22 bytes; comment max 65535 → search window
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i--) {
    if (readU32(buf, i) === SIG_EOCD) return i
  }
  return -1
}

function parseCentralDirectory(buf: Buffer): CenEntry[] | null {
  const eocd = findEocd(buf)
  if (eocd < 0) return null

  const totalEntries = readU16(buf, eocd + 10)
  const cdSize = readU32(buf, eocd + 12)
  const cdOffset = readU32(buf, eocd + 16)

  if (cdOffset + cdSize > buf.length) return null

  const entries: CenEntry[] = []
  let off = cdOffset
  const end = cdOffset + cdSize

  while (off + 46 <= end && entries.length < totalEntries) {
    if (readU32(buf, off) !== SIG_CEN) return null
    const versionMadeBy = readU16(buf, off + 4)
    const method = readU16(buf, off + 10)
    const compressedSize = readU32(buf, off + 20)
    const uncompressedSize = readU32(buf, off + 24)
    const nameLen = readU16(buf, off + 28)
    const extraLen = readU16(buf, off + 30)
    const commentLen = readU16(buf, off + 32)
    const externalAttrs = readU32(buf, off + 38)
    const localHeaderOffset = readU32(buf, off + 42)
    const nameStart = off + 46
    if (nameStart + nameLen > end) return null
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const isDir = name.endsWith('/')
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDir,
      versionMadeBy,
      externalAttrs,
    })
    off = nameStart + nameLen + extraLen + commentLen
  }

  return entries
}

/**
 * Read compressed payload for a local file header at `localOffset`.
 */
function localFilePayload(
  buf: Buffer,
  localOffset: number,
  compressedSize: number,
): Buffer | null {
  if (localOffset + 30 > buf.length) return null
  if (readU32(buf, localOffset) !== SIG_LOC) return null
  const nameLen = readU16(buf, localOffset + 26)
  const extraLen = readU16(buf, localOffset + 28)
  const dataStart = localOffset + 30 + nameLen + extraLen
  if (dataStart + compressedSize > buf.length) return null
  return buf.subarray(dataStart, dataStart + compressedSize)
}

/**
 * Inflate deflated entry; refuse if output would exceed `maxUncompressed`.
 * Uses sync inflate with a hard byte cap via slice of claimed size when honest,
 * or inflateRawSync with size check after (Node doesn't stream-cap easily sync).
 *
 * For bomb detection we inflate and measure; catch Z_BUF_ERROR / size overrun.
 */
function inflateCapped(
  compressed: Buffer,
  maxUncompressed: number,
  claimedUncompressed: number,
): { ok: true; bytes: number } | { ok: false; bytes: number } {
  // If claimed size already over limit, no need to inflate
  if (claimedUncompressed > maxUncompressed) {
    return { ok: false, bytes: claimedUncompressed }
  }
  try {
    // Cap output buffer so zlib cannot allocate unbounded memory for a lie
    const out = inflateRawSync(compressed, {
      maxOutputLength: Math.min(
        maxUncompressed + 1,
        Math.max(claimedUncompressed, 1) + 1,
      ),
    })
    if (out.length > maxUncompressed) {
      return { ok: false, bytes: out.length }
    }
    return { ok: true, bytes: out.length }
  } catch {
    // maxOutputLength exceeded or corrupt stream → treat as over limit / malformed
    return { ok: false, bytes: maxUncompressed + 1 }
  }
}

/**
 * Scan a zip buffer against unpack limits.
 *
 * Phase: central-directory totals for count/depth/declared sizes; for each
 * deflated file entry whose declared ratio exceeds `limits.maxRatio`, inflate
 * locally (capped) so a lying CD cannot sneak past.
 */
export function scanZipUnpackLimits(
  zipBytes: Buffer,
  limits: ZipUnpackLimits,
): ZipUnpackLimitDecision {
  const emptyStats: ZipUnpackScanStats = {
    entries: 0,
    maxDepth: 0,
    compressedBytes: 0,
    uncompressedBytes: 0,
  }

  if (zipBytes.length < 22) {
    return {
      allow: false,
      code: 'zip_malformed',
      detail: 'Zip archive too small or missing EOCD',
      stats: emptyStats,
      limit: 0,
      actual: zipBytes.length,
    }
  }

  const cen = parseCentralDirectory(zipBytes)
  if (cen == null) {
    return {
      allow: false,
      code: 'zip_malformed',
      detail: 'Zip central directory could not be parsed',
      stats: emptyStats,
      limit: 0,
      actual: 0,
    }
  }

  let fileEntries = 0
  let maxDepth = 0
  let compressedBytes = 0
  let uncompressedBytes = 0
  const fileNames: string[] = []

  for (const e of cen) {
    const special = classifyZipSpecialEntry({
      name: e.name,
      versionMadeBy: e.versionMadeBy,
      externalAttrs: e.externalAttrs,
    })
    if (special) {
      return {
        allow: false,
        code: zipSpecialCode(special.entryClass),
        detail: special.detail,
        stats: emptyStats,
        limit: 0,
        actual: 0,
        entry: e.name,
        entryClass: special.entryClass,
      }
    }

    const depth = zipEntryDepth(e.name)
    if (depth > maxDepth) maxDepth = depth
    if (e.isDir) continue

    fileNames.push(e.name)
    fileEntries++
    compressedBytes += e.compressedSize
    uncompressedBytes += e.uncompressedSize

    // Early exits on running totals (declared)
    const running: ZipUnpackScanStats = {
      entries: fileEntries,
      maxDepth,
      compressedBytes,
      uncompressedBytes,
    }
    const early = decideZipUnpackLimits(running, limits)
    if (!early.allow) return early

    // Deflated + suspicious declared ratio → verify by inflate
    if (
      e.method === METHOD_DEFLATE &&
      e.compressedSize > 0 &&
      e.uncompressedSize / e.compressedSize > limits.maxRatio
    ) {
      const payload = localFilePayload(
        zipBytes,
        e.localHeaderOffset,
        e.compressedSize,
      )
      if (payload == null) {
        return {
          allow: false,
          code: 'zip_malformed',
          detail: `Could not read local data for ${e.name}`,
          stats: running,
          limit: 0,
          actual: 0,
        }
      }
      const remainingBudget =
        limits.maxUncompressedBytes - (uncompressedBytes - e.uncompressedSize)
      const inflated = inflateCapped(
        payload,
        Math.max(0, remainingBudget),
        e.uncompressedSize,
      )
      if (!inflated.ok) {
        // Prefer ratio vs size code based on which limit we'd hit
        if (inflated.bytes > limits.maxUncompressedBytes) {
          return {
            allow: false,
            code: 'zip_uncompressed_too_large',
            detail: `Inflating ${e.name} exceeds uncompressed size limit`,
            stats: {
              ...running,
              uncompressedBytes:
                uncompressedBytes - e.uncompressedSize + inflated.bytes,
            },
            limit: limits.maxUncompressedBytes,
            actual: uncompressedBytes - e.uncompressedSize + inflated.bytes,
          }
        }
        return {
          allow: false,
          code: 'zip_ratio_too_high',
          detail: `Inflating ${e.name} exceeds compression ratio limit`,
          stats: running,
          limit: limits.maxRatio,
          actual:
            e.compressedSize > 0
              ? inflated.bytes / e.compressedSize
              : limits.maxRatio + 1,
        }
      }
      // Replace declared with measured for this entry in totals
      uncompressedBytes =
        uncompressedBytes - e.uncompressedSize + inflated.bytes
    } else if (e.method !== METHOD_STORED && e.method !== METHOD_DEFLATE) {
      // Unknown method — treat as opaque; still count declared sizes
      continue
    }
  }

  const collision = findZipCaseCollision(fileNames)
  if (collision) {
    return {
      allow: false,
      code: 'zip_case_collision',
      detail: `Zip entries "${collision.a}" and "${collision.b}" differ only by case`,
      stats: {
        entries: fileEntries,
        maxDepth,
        compressedBytes,
        uncompressedBytes,
      },
      limit: 0,
      actual: 0,
      entry: collision.b,
      entryClass: 'case_collision',
    }
  }

  const stats: ZipUnpackScanStats = {
    entries: fileEntries,
    maxDepth,
    compressedBytes,
    uncompressedBytes,
  }
  return decideZipUnpackLimits(stats, limits)
}
