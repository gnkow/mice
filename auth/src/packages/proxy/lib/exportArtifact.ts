/**
 * Deep module: prepared export artifact (#181 / Q20).
 *
 * Layout (store-only zip):
 *   1. MICE-EXPORT-MANIFEST.json  — completeness manifest (#179)
 *   2. archive.zip               — oxen archive payload
 *   3. MICE-EXPORT-CHECKSUM.sha256 — SHA-256 hex of (manifest bytes || payload bytes)
 *
 * Truncated downloads fail verification (missing EOCD / checksum mismatch).
 * Ranged resume uses exportRange + exportPreparedStore (#182).
 */

import { createHash } from 'node:crypto'
import type { ExportManifest } from './exportManifest.js'

export const EXPORT_MANIFEST_ENTRY = 'MICE-EXPORT-MANIFEST.json'
export const EXPORT_PAYLOAD_ENTRY = 'archive.zip'
export const EXPORT_CHECKSUM_ENTRY = 'MICE-EXPORT-CHECKSUM.sha256'
export const EXPORT_ARTIFACT_CONTENT_TYPE = 'application/vnd.mice.export+zip'
export const EXPORT_ARTIFACT_HEADER = 'x-mice-export-artifact'

type ZipEntry = { name: string; data: Uint8Array }

function crc32(buf: Uint8Array): number {
  let c = 0xffff_ffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (0xedb8_8320 ^ (c >>> 1)) : c >>> 1
    }
  }
  return (c ^ 0xffff_ffff) >>> 0
}

function u16(n: number): Uint8Array {
  const b = new Uint8Array(2)
  b[0] = n & 0xff
  b[1] = (n >>> 8) & 0xff
  return b
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4)
  b[0] = n & 0xff
  b[1] = (n >>> 8) & 0xff
  b[2] = (n >>> 16) & 0xff
  b[3] = (n >>> 24) & 0xff
  return b
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** Build a store-only zip from ordered entries. */
export function buildStoreZip(entries: ZipEntry[]): Uint8Array {
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)
    const local = concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(entry.data.length),
      u32(entry.data.length),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
      entry.data,
    ])
    const central = concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(entry.data.length),
      u32(entry.data.length),
      u16(nameBytes.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      nameBytes,
    ])
    locals.push(local)
    centrals.push(central)
    offset += local.length
  }
  const centralDir = concat(centrals)
  const end = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ])
  return concat([...locals, centralDir, end])
}

function findSig(buf: Uint8Array, sig: number): boolean {
  const a = sig & 0xff
  const b = (sig >>> 8) & 0xff
  const c = (sig >>> 16) & 0xff
  const d = (sig >>> 24) & 0xff
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === a && buf[i + 1] === b && buf[i + 2] === c && buf[i + 3] === d) return true
  }
  return false
}

function readU16(buf: Uint8Array, i: number): number {
  return buf[i]! | (buf[i + 1]! << 8)
}

function readU32(buf: Uint8Array, i: number): number {
  return (
    (buf[i]! |
      (buf[i + 1]! << 8) |
      (buf[i + 2]! << 16) |
      (buf[i + 3]! << 24)) >>>
    0
  )
}

/** Parse store-only zip local entries until the central directory. */
export function parseStoreZipEntries(buf: Uint8Array): ZipEntry[] {
  const entries: ZipEntry[] = []
  let i = 0
  while (i + 30 <= buf.length) {
    const sig = readU32(buf, i)
    if (sig === 0x02014b50 || sig === 0x06054b50) break
    if (sig !== 0x04034b50) {
      throw new Error(`invalid zip local signature at ${i}`)
    }
    const nameLen = readU16(buf, i + 26)
    const extraLen = readU16(buf, i + 28)
    const comp = readU32(buf, i + 18)
    const method = readU16(buf, i + 8)
    if (method !== 0) throw new Error(`unsupported zip method ${method}`)
    const nameStart = i + 30
    const name = Buffer.from(buf.subarray(nameStart, nameStart + nameLen)).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    const dataEnd = dataStart + comp
    if (dataEnd > buf.length) throw new Error('truncated zip local entry')
    entries.push({ name, data: buf.subarray(dataStart, dataEnd) })
    i = dataEnd
  }
  if (entries.length === 0) throw new Error('zip has no local entries')
  return entries
}

function payloadDigest(manifestBytes: Uint8Array, payload: Uint8Array): string {
  return createHash('sha256').update(manifestBytes).update(payload).digest('hex')
}

/** Wrap an oxen zip + completeness manifest into a prepared artifact. */
export function buildPreparedExportArtifact(
  manifest: ExportManifest,
  payloadZip: Uint8Array,
): Uint8Array {
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
  const checksum = Buffer.from(payloadDigest(manifestBytes, payloadZip), 'utf8')
  return buildStoreZip([
    { name: EXPORT_MANIFEST_ENTRY, data: manifestBytes },
    { name: EXPORT_PAYLOAD_ENTRY, data: payloadZip },
    { name: EXPORT_CHECKSUM_ENTRY, data: checksum },
  ])
}

export type VerifyPreparedExport =
  | { ok: true; manifest: ExportManifest; payload: Uint8Array; digest: string }
  | { ok: false; error: string }

/** Verify prepared artifact integrity; truncated or tampered bytes fail. */
export function verifyPreparedExportArtifact(buf: Uint8Array): VerifyPreparedExport {
  let entries: ZipEntry[]
  try {
    entries = parseStoreZipEntries(buf)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (entries.length < 3) {
    return { ok: false, error: 'prepared export missing required entries' }
  }
  const [manifestEntry, payloadEntry, checksumEntry] = entries
  if (manifestEntry!.name !== EXPORT_MANIFEST_ENTRY) {
    return { ok: false, error: `first entry must be ${EXPORT_MANIFEST_ENTRY}` }
  }
  if (payloadEntry!.name !== EXPORT_PAYLOAD_ENTRY) {
    return { ok: false, error: `second entry must be ${EXPORT_PAYLOAD_ENTRY}` }
  }
  if (checksumEntry!.name !== EXPORT_CHECKSUM_ENTRY) {
    return { ok: false, error: `third entry must be ${EXPORT_CHECKSUM_ENTRY}` }
  }
  // Trailing central directory must be present (detects mid-stream truncation).
  if (!findSig(buf, 0x02014b50) || !findSig(buf, 0x06054b50)) {
    return { ok: false, error: 'prepared export truncated (missing zip directory)' }
  }
  let manifest: ExportManifest
  try {
    manifest = JSON.parse(Buffer.from(manifestEntry!.data).toString('utf8')) as ExportManifest
  } catch {
    return { ok: false, error: 'manifest is not valid JSON' }
  }
  const expected = payloadDigest(manifestEntry!.data, payloadEntry!.data)
  const claimed = Buffer.from(checksumEntry!.data).toString('utf8').trim()
  if (claimed !== expected) {
    return { ok: false, error: 'trailing checksum mismatch' }
  }
  return { ok: true, manifest, payload: payloadEntry!.data, digest: expected }
}
