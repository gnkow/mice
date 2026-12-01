/**
 * Body size caps for oxen transfer routes (#166).
 *
 * Chunk PUTs are typically 4 MiB; zip import is larger. Refuse declared
 * Content-Length over the cap before reading, and enforce the same cap while
 * streaming so missing/lying Content-Length cannot exhaust memory.
 */

/** One chunk PUT (web LARGE_CHUNK is 4 MiB) — headroom for framing. */
export const CHUNK_BODY_MAX_BYTES = 8 * 1024 * 1024

/** Zip multipart import — whole request including form fields. */
export const ZIP_IMPORT_BODY_MAX_BYTES = 512 * 1024 * 1024

export type TransferBodyKind = 'chunk' | 'zip_import'

export function transferBodyKind(
  method: string,
  pathname: string,
  contentType: string,
): TransferBodyKind | null {
  const ct = contentType.split(';')[0]!.trim().toLowerCase()
  const m = method.toUpperCase()
  if (
    m === 'PUT' &&
    ct === 'application/octet-stream' &&
    /\/versions\/[^/]+\/chunks\/?$/.test(pathname)
  ) {
    return 'chunk'
  }
  if (
    m === 'POST' &&
    ct === 'multipart/form-data' &&
    /\/import\/upload\//.test(pathname)
  ) {
    return 'zip_import'
  }
  return null
}

export function maxBytesForTransferKind(kind: TransferBodyKind): number {
  if (kind === 'chunk') {
    const fromEnv = Number(process.env.TRANSFER_CHUNK_MAX_BYTES)
    return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : CHUNK_BODY_MAX_BYTES
  }
  const fromEnv = Number(process.env.TRANSFER_ZIP_MAX_BYTES)
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : ZIP_IMPORT_BODY_MAX_BYTES
}

/** Parse Content-Length; null when absent or unusable. */
export function parseContentLength(header: string | null | undefined): number | null {
  if (header == null || header.trim() === '') return null
  const n = Number(header)
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return null
  return n
}

/** True when a declared Content-Length already exceeds the cap (refuse before read). */
export function contentLengthExceedsLimit(
  contentLength: number | null,
  maxBytes: number,
): boolean {
  return contentLength != null && contentLength > maxBytes
}

export class BodyTooLargeError extends Error {
  readonly code = 'body_too_large' as const
  constructor(readonly maxBytes: number) {
    super(`Request body exceeds limit of ${maxBytes} bytes`)
    this.name = 'BodyTooLargeError'
  }
}

/**
 * Pipe `source` while counting bytes; error the stream if the cap is exceeded.
 * Callers that need the whole buffer can `collectBytesWithLimit` instead.
 */
export function enforceByteLimit(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  let seen = 0
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength
        if (seen > maxBytes) {
          controller.error(new BodyTooLargeError(maxBytes))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
}

/** Read a stream into memory, aborting as soon as `maxBytes` is exceeded. */
export async function collectBytesWithLimit(
  source: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!source) return new Uint8Array()
  const limited = enforceByteLimit(source, maxBytes)
  const reader = limited.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    parts.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}
