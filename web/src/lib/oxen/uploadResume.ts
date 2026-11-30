/**
 * Durable client checkpoint for interrupted large uploads (#170).
 *
 * Oxen keeps received chunks under the content hash; we only need the next
 * byte offset so a retry skips work already accepted. Storage is local to the
 * browser (same origin). BFF stays a stateless proxy — oxen is the durable
 * chunk store across BFF instances.
 */

export type LargeUploadCheckpoint = {
  namespace: string
  repo: string
  hash: string
  size: number
  fileName: string
  /** Next byte offset to PUT (multiple of the chunk size, except when done). */
  nextOffset: number
  updatedAt: number
}

const STORAGE_PREFIX = 'mice:large-upload:'

export function largeUploadCheckpointKey(input: {
  namespace: string
  repo: string
  hash: string
  size: number
}): string {
  return `${STORAGE_PREFIX}${input.namespace}/${input.repo}/${input.hash}:${input.size}`
}

/** Pure: where the next chunk PUT should start given a saved checkpoint. */
export function resumeOffsetFromCheckpoint(
  checkpoint: LargeUploadCheckpoint | null | undefined,
  fileSize: number,
): number {
  if (!checkpoint) return 0
  const next = checkpoint.nextOffset
  if (!Number.isFinite(next) || next < 0) return 0
  if (next > fileSize) return 0
  return next
}

/** Pure: byte offsets to PUT from `start` through `size` (exclusive end). */
export function chunkOffsetsFrom(
  start: number,
  size: number,
  chunkSize: number,
): number[] {
  if (chunkSize <= 0 || size <= 0 || start >= size) return []
  const offsets: number[] = []
  for (let offset = Math.max(0, start); offset < size; offset += chunkSize) {
    offsets.push(offset)
  }
  return offsets
}

export type LargeUploadStorage = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function defaultStorage(): LargeUploadStorage | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null
    return globalThis.localStorage
  } catch {
    return null
  }
}

export function loadLargeUploadCheckpoint(
  input: { namespace: string; repo: string; hash: string; size: number },
  storage: LargeUploadStorage | null = defaultStorage(),
): LargeUploadCheckpoint | null {
  if (!storage) return null
  const raw = storage.getItem(largeUploadCheckpointKey(input))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as LargeUploadCheckpoint
    if (
      parsed.namespace !== input.namespace ||
      parsed.repo !== input.repo ||
      parsed.hash !== input.hash ||
      parsed.size !== input.size ||
      typeof parsed.nextOffset !== 'number'
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function saveLargeUploadCheckpoint(
  checkpoint: LargeUploadCheckpoint,
  storage: LargeUploadStorage | null = defaultStorage(),
): void {
  if (!storage) return
  storage.setItem(
    largeUploadCheckpointKey(checkpoint),
    JSON.stringify({ ...checkpoint, updatedAt: Date.now() }),
  )
}

export function clearLargeUploadCheckpoint(
  input: { namespace: string; repo: string; hash: string; size: number },
  storage: LargeUploadStorage | null = defaultStorage(),
): void {
  if (!storage) return
  storage.removeItem(largeUploadCheckpointKey(input))
}
