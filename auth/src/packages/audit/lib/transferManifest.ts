/**
 * Deep module: SHA-256 transfer manifest on Outcome (#176 / Q4, Q15).
 *
 * Per-file digests live on the Outcome in immudb. Client name/mtime are recorded
 * under `client_asserted` so auditors see they were not server-verified.
 */

import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'

export const TRANSFER_MANIFEST_SCHEMA = 'mice.transfer_manifest.v1' as const

export type TransferManifestKind =
  | 'chunked_upload'
  | 'zip_import'
  /** Oxen CLI push complete — commit tree digests (#186). */
  | 'cli_push'
  /** Oxen CLI clone complete — commit tree digests (#187). */
  | 'cli_clone'

export type TransferManifestFile = {
  path: string
  sha256: string
  /** Original name / mtime supplied by the client or zip producer — not verified. */
  client_asserted: {
    name?: string
    /** ISO-8601 when known. */
    mtime?: string
  }
}

export type TransferManifest = {
  schema: typeof TRANSFER_MANIFEST_SCHEMA
  kind: TransferManifestKind
  files: TransferManifestFile[]
}

export type ClientAssertedFileMeta = {
  name?: string
  /** Epoch ms or ISO string from the client. */
  mtime?: string
}

/** Parse optional client-asserted name/mtime from a create JSON body. */
export function parseClientAssertedFileMeta(body: unknown): ClientAssertedFileMeta {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return {}
  const record = body as Record<string, unknown>
  const nameRaw = record.file_name ?? record.filename ?? record.name
  const name =
    typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim().slice(0, 1024) : undefined

  const mtimeRaw =
    record.client_mtime ?? record.mtime ?? record.last_modified ?? record.lastModified
  let mtime: string | undefined
  if (typeof mtimeRaw === 'string' && mtimeRaw.trim()) {
    const t = Date.parse(mtimeRaw.trim())
    if (Number.isFinite(t)) mtime = new Date(t).toISOString()
  } else if (typeof mtimeRaw === 'number' && Number.isFinite(mtimeRaw) && mtimeRaw >= 0) {
    mtime = new Date(mtimeRaw).toISOString()
  }

  return {
    ...(name ? { name } : {}),
    ...(mtime ? { mtime } : {}),
  }
}

/** Single-file chunked upload manifest after SHA-256 verify. */
export function buildChunkedUploadManifest(input: {
  path: string
  sha256: string
  clientAsserted?: ClientAssertedFileMeta
}): TransferManifest {
  const asserted = input.clientAsserted ?? {}
  return {
    schema: TRANSFER_MANIFEST_SCHEMA,
    kind: 'chunked_upload',
    files: [
      {
        path: input.path,
        sha256: input.sha256.toLowerCase(),
        client_asserted: {
          ...(asserted.name ? { name: asserted.name } : {}),
          ...(asserted.mtime ? { mtime: asserted.mtime } : {}),
        },
      },
    ],
  }
}

/** Outcome detail fragment carrying the transfer manifest. */
export function transferManifestOutcomeDetail(
  manifest: TransferManifest,
): { transfer_manifest: TransferManifest } {
  return { transfer_manifest: manifest }
}

/** SHA-256 hex of a canonical transfer manifest (lineage reference, #177). */
export function digestTransferManifest(manifest: TransferManifest): string {
  const ordered = {
    schema: manifest.schema,
    kind: manifest.kind,
    files: manifest.files.map((f) => ({
      path: f.path,
      sha256: f.sha256,
      client_asserted: {
        ...(f.client_asserted.name ? { name: f.client_asserted.name } : {}),
        ...(f.client_asserted.mtime ? { mtime: f.client_asserted.mtime } : {}),
      },
    })),
  }
  return createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex')
}

/** Lineage `detail` fields that reference the Outcome's transfer_manifest. */
export function transferLineageDetail(manifest: TransferManifest): {
  transfer_manifest_digest: string
  transfer_manifest_schema: typeof TRANSFER_MANIFEST_SCHEMA
  transfer_manifest_kind: TransferManifestKind
  file_count: number
} {
  return {
    transfer_manifest_digest: digestTransferManifest(manifest),
    transfer_manifest_schema: manifest.schema,
    transfer_manifest_kind: manifest.kind,
    file_count: manifest.files.length,
  }
}

// --- Zip → manifest (CD walk + per-file SHA-256) ---

const SIG_EOCD = 0x06054b50
const SIG_CEN = 0x02014b50
const SIG_LOC = 0x04034b50
const METHOD_STORED = 0
const METHOD_DEFLATE = 8

function readU16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off)
}
function readU32(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off)
}

function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i--) {
    if (readU32(buf, i) === SIG_EOCD) return i
  }
  return -1
}

/** MS-DOS date/time → ISO UTC (best-effort; zip times are local and unsigned). */
export function dosDateTimeToIso(dosTime: number, dosDate: number): string | undefined {
  if (dosDate === 0 && dosTime === 0) return undefined
  const year = ((dosDate >> 9) & 0x7f) + 1980
  const month = (dosDate >> 5) & 0x0f
  const day = dosDate & 0x1f
  const hour = (dosTime >> 11) & 0x1f
  const minute = (dosTime >> 5) & 0x3f
  const second = (dosTime & 0x1f) * 2
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const ms = Date.UTC(year, month - 1, day, hour, minute, second)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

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

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Build a transfer manifest from zip bytes (file entries only).
 * Digests are of uncompressed content. Entry name/mtime are client_asserted.
 */
export function buildZipImportManifest(zipBytes: Buffer): TransferManifest | null {
  if (zipBytes.length < 22) return null
  const eocd = findEocd(zipBytes)
  if (eocd < 0) return null
  const totalEntries = readU16(zipBytes, eocd + 10)
  const cdSize = readU32(zipBytes, eocd + 12)
  const cdOffset = readU32(zipBytes, eocd + 16)
  if (cdOffset + cdSize > zipBytes.length) return null

  const files: TransferManifestFile[] = []
  let off = cdOffset
  const end = cdOffset + cdSize
  let seen = 0

  while (off + 46 <= end && seen < totalEntries) {
    if (readU32(zipBytes, off) !== SIG_CEN) return null
    const method = readU16(zipBytes, off + 10)
    const dosTime = readU16(zipBytes, off + 12)
    const dosDate = readU16(zipBytes, off + 14)
    const compressedSize = readU32(zipBytes, off + 20)
    const nameLen = readU16(zipBytes, off + 28)
    const extraLen = readU16(zipBytes, off + 30)
    const commentLen = readU16(zipBytes, off + 32)
    const localHeaderOffset = readU32(zipBytes, off + 42)
    const nameStart = off + 46
    if (nameStart + nameLen > end) return null
    const name = zipBytes.subarray(nameStart, nameStart + nameLen).toString('utf8')
    off = nameStart + nameLen + extraLen + commentLen
    seen++

    if (name.endsWith('/')) continue

    const payload = localFilePayload(zipBytes, localHeaderOffset, compressedSize)
    if (payload == null) return null

    let raw: Buffer
    if (method === METHOD_STORED) {
      raw = payload
    } else if (method === METHOD_DEFLATE) {
      try {
        raw = inflateRawSync(payload)
      } catch {
        return null
      }
    } else {
      // Unknown method — digest compressed bytes and still record the entry.
      raw = payload
    }

    const mtime = dosDateTimeToIso(dosTime, dosDate)
    files.push({
      path: name,
      sha256: sha256Hex(raw),
      client_asserted: {
        name,
        ...(mtime ? { mtime } : {}),
      },
    })
  }

  return {
    schema: TRANSFER_MANIFEST_SCHEMA,
    kind: 'zip_import',
    files,
  }
}
