/**
 * Stream oxen payload → disk prepared export artifact (#182).
 *
 * Never holds the full payload in RAM. Zip32 only — payloads ≥ 4 GiB fail closed
 * (zip64 deferred). CRC uses a table-driven update suitable for GB streams.
 */

import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { Readable } from 'node:stream'
import type { ExportManifest } from './exportManifest.js'
import {
  EXPORT_CHECKSUM_ENTRY,
  EXPORT_MANIFEST_ENTRY,
  EXPORT_PAYLOAD_ENTRY,
} from './exportArtifact.js'

/** Zip32 local/central size fields are u32 — refuse at/above this. */
export const ZIP32_MAX_ENTRY_BYTES = 0xffff_ffff

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function crc32Update(crc: number, buf: Uint8Array): number {
  let c = crc >>> 0
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  }
  return c >>> 0
}

export function crc32Finish(crc: number): number {
  return (crc ^ 0xffff_ffff) >>> 0
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n >>> 0, 0)
  return b
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n >>> 0, 0)
  return b
}

function localHeader(name: string, crc: number, size: number): Buffer {
  if (size > ZIP32_MAX_ENTRY_BYTES) {
    throw new Error(`zip entry exceeds zip32 limit (${size} bytes)`)
  }
  const nameBytes = Buffer.from(name, 'utf8')
  return Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(crc),
    u32(size),
    u32(size),
    u16(nameBytes.length),
    u16(0),
    nameBytes,
  ])
}

function centralHeader(
  name: string,
  crc: number,
  size: number,
  offset: number,
): Buffer {
  if (size > ZIP32_MAX_ENTRY_BYTES || offset > ZIP32_MAX_ENTRY_BYTES) {
    throw new Error('zip central directory exceeds zip32 limit')
  }
  const nameBytes = Buffer.from(name, 'utf8')
  return Buffer.concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(crc),
    u32(size),
    u32(size),
    u16(nameBytes.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(offset),
    nameBytes,
  ])
}

function endOfCentral(entries: number, centralSize: number, centralOffset: number): Buffer {
  if (
    centralSize > ZIP32_MAX_ENTRY_BYTES ||
    centralOffset > ZIP32_MAX_ENTRY_BYTES ||
    entries > 0xffff
  ) {
    throw new Error('zip end-of-central exceeds zip32 limit')
  }
  return Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries),
    u16(entries),
    u32(centralSize),
    u32(centralOffset),
    u16(0),
  ])
}

async function writeStream(
  dest: NodeJS.WritableStream,
  chunk: Buffer | Uint8Array,
): Promise<void> {
  if (!dest.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      dest.once('drain', resolve)
      dest.once('error', reject)
    })
  }
}

function asNodeReadable(
  source: ReadableStream<Uint8Array> | NodeJS.ReadableStream | AsyncIterable<Uint8Array>,
): Readable {
  if (typeof (source as ReadableStream<Uint8Array>).getReader === 'function') {
    return Readable.fromWeb(
      source as import('node:stream/web').ReadableStream<Uint8Array>,
    )
  }
  if (Symbol.asyncIterator in Object(source)) {
    return Readable.from(source as AsyncIterable<Uint8Array>)
  }
  return Readable.from(source as NodeJS.ReadableStream)
}

/**
 * Spill oxen payload to `payloadPath`, hashing SHA-256(manifest||payload) and CRC.
 * Then assemble the prepared store-zip at `partPath` and rename to `destPath`.
 */
export async function writePreparedExportToDisk(input: {
  manifest: ExportManifest
  payload: ReadableStream<Uint8Array> | NodeJS.ReadableStream | AsyncIterable<Uint8Array>
  destPath: string
  partPath: string
  payloadPath: string
  onProgress?: (bytesDone: number) => void
}): Promise<{ sizeBytes: number; digest: string; payloadBytes: number }> {
  const manifestBytes = Buffer.from(JSON.stringify(input.manifest), 'utf8')
  const digest = createHash('sha256').update(manifestBytes)
  let payloadCrc = 0xffff_ffff
  let payloadBytes = 0

  const payloadOut = createWriteStream(input.payloadPath)
  const readable = asNodeReadable(input.payload)
  await new Promise<void>((resolve, reject) => {
    readable.on('data', (chunk: Buffer | Uint8Array) => {
      const buf = chunk instanceof Buffer ? chunk : Buffer.from(chunk)
      payloadBytes += buf.length
      if (payloadBytes > ZIP32_MAX_ENTRY_BYTES) {
        readable.destroy(new Error(`export payload exceeds zip32 limit (${payloadBytes} bytes)`))
        payloadOut.destroy()
        reject(new Error(`export payload exceeds zip32 limit (${payloadBytes} bytes)`))
        return
      }
      digest.update(buf)
      payloadCrc = crc32Update(payloadCrc, buf)
      input.onProgress?.(payloadBytes)
      if (!payloadOut.write(buf)) {
        readable.pause()
        payloadOut.once('drain', () => readable.resume())
      }
    })
    readable.on('error', reject)
    payloadOut.on('error', reject)
    readable.on('end', () => {
      payloadOut.end(() => resolve())
    })
  })

  const payloadCrcFinal = crc32Finish(payloadCrc)
  const digestHex = digest.digest('hex')
  const checksumBytes = Buffer.from(digestHex, 'utf8')
  const manifestCrc = crc32Finish(crc32Update(0xffff_ffff, manifestBytes))
  const checksumCrc = crc32Finish(crc32Update(0xffff_ffff, checksumBytes))

  const out = createWriteStream(input.partPath)
  let offset = 0

  const manifestLocal = localHeader(EXPORT_MANIFEST_ENTRY, manifestCrc, manifestBytes.length)
  await writeStream(out, manifestLocal)
  await writeStream(out, manifestBytes)
  const manifestOffset = offset
  offset += manifestLocal.length + manifestBytes.length

  const payloadLocal = localHeader(EXPORT_PAYLOAD_ENTRY, payloadCrcFinal, payloadBytes)
  await writeStream(out, payloadLocal)
  const payloadOffset = offset
  offset += payloadLocal.length
  await new Promise<void>((resolve, reject) => {
    const payloadIn = createReadStream(input.payloadPath)
    payloadIn.on('error', reject)
    out.on('error', reject)
    payloadIn.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      if (!out.write(buf)) {
        payloadIn.pause()
        out.once('drain', () => payloadIn.resume())
      }
    })
    payloadIn.on('end', () => resolve())
  })
  offset += payloadBytes

  const checksumLocal = localHeader(
    EXPORT_CHECKSUM_ENTRY,
    checksumCrc,
    checksumBytes.length,
  )
  await writeStream(out, checksumLocal)
  await writeStream(out, checksumBytes)
  const checksumOffset = offset
  offset += checksumLocal.length + checksumBytes.length

  const central = Buffer.concat([
    centralHeader(EXPORT_MANIFEST_ENTRY, manifestCrc, manifestBytes.length, manifestOffset),
    centralHeader(EXPORT_PAYLOAD_ENTRY, payloadCrcFinal, payloadBytes, payloadOffset),
    centralHeader(EXPORT_CHECKSUM_ENTRY, checksumCrc, checksumBytes.length, checksumOffset),
  ])
  await writeStream(out, central)
  await writeStream(out, endOfCentral(3, central.length, offset))

  await new Promise<void>((resolve, reject) => {
    out.end(() => resolve())
    out.on('error', reject)
  })

  renameSync(input.partPath, input.destPath)
  try {
    rmSync(input.payloadPath, { force: true })
  } catch {
    /* ignore */
  }
  const sizeBytes = statSync(input.destPath).size
  return { sizeBytes, digest: digestHex, payloadBytes }
}
