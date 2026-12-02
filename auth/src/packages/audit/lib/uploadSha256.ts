/**
 * Deep module: client SHA-256 claim + BFF verify-at-complete (#168).
 *
 * SHA-256 is authoritative integrity evidence; XXH3 stays oxen's version id.
 * Claim is accepted at create; verification streams the assembled blob at complete.
 * Hash-mismatch Outcome + admin notify: see uploadHashMismatch (#169).
 */

import { createHash } from 'node:crypto'

const SHA256_HEX = /^[0-9a-f]{64}$/i

export type Sha256ClaimParse =
  | { ok: true; claim: string }
  | { ok: true; claim: null }
  | { ok: false; error: string }

/**
 * Read a client SHA-256 claim from a create body.
 * Accepts `sha256` or `sha_256` (64-char hex). Absent → null claim (legacy clients).
 */
export function parseClientSha256Claim(body: unknown): Sha256ClaimParse {
  if (body == null) return { ok: true, claim: null }
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'SHA-256 claim body must be a JSON object' }
  }
  const record = body as Record<string, unknown>
  const raw = record.sha256 ?? record.sha_256
  if (raw == null || raw === '') return { ok: true, claim: null }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'SHA-256 claim must be a hex string' }
  }
  const claim = raw.trim().toLowerCase()
  if (!SHA256_HEX.test(claim)) {
    return { ok: false, error: 'SHA-256 claim must be 64 lowercase hex characters' }
  }
  return { ok: true, claim }
}

/** Stream (or buffer) → lowercase SHA-256 hex. */
export async function sha256HexOf(
  source: ReadableStream<Uint8Array> | Uint8Array,
): Promise<string> {
  const hash = createHash('sha256')
  if (source instanceof Uint8Array) {
    hash.update(source)
    return hash.digest('hex')
  }
  const reader = source.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value?.byteLength) hash.update(value)
  }
  return hash.digest('hex')
}

export type UploadBlobReader = (input: {
  namespace: string
  repo: string
  uploadId: string
}) => Promise<ReadableStream<Uint8Array> | Uint8Array | null>

/** Default: no storage adapter (complete skips verify as unread until wired). */
let activeBlobReader: UploadBlobReader = async () => null

/** Swap the blob reader (tests inject bytes; production streams from oxen). */
export function useUploadBlobReader(reader: UploadBlobReader): void {
  activeBlobReader = reader
}

export function uploadBlobReader(): UploadBlobReader {
  return activeBlobReader
}

export type UploadSha256VerifyResult =
  | { status: 'skipped' }
  | { status: 'verified'; digest: string }
  | { status: 'mismatch'; digest: string; claim: string }
  | { status: 'unread'; claim: string }

/**
 * When a claim was recorded at create, stream the assembled blob and compare.
 * No claim → skipped (legacy create). Unreadable blob → unread (caller decides).
 */
export async function verifyUploadSha256AtComplete(input: {
  claim: string | undefined
  namespace: string
  repo: string
  uploadId: string
  readBlob: UploadBlobReader
}): Promise<UploadSha256VerifyResult> {
  const claim = input.claim?.trim().toLowerCase()
  if (!claim) return { status: 'skipped' }
  const body = await input.readBlob({
    namespace: input.namespace,
    repo: input.repo,
    uploadId: input.uploadId,
  })
  if (!body) return { status: 'unread', claim }
  const digest = await sha256HexOf(body)
  if (digest === claim) return { status: 'verified', digest }
  return { status: 'mismatch', digest, claim }
}
