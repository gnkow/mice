import { createSHA256, createXXHash128 } from 'hash-wasm'

const CHUNK = 4 * 1024 * 1024

/**
 * One pass over `file`: oxen XXH3-128 version id + authoritative SHA-256 claim (#168).
 * Progress is total bytes read (same for both digests).
 */
export async function hashFileForUpload(
  file: File,
  onProgress?: (bytesRead: number, totalBytes: number) => void,
  signal?: AbortSignal,
): Promise<{ versionId: string; sha256: string }> {
  const xxh = await createXXHash128()
  const sha = await createSHA256()
  xxh.init()
  sha.init()
  let offset = 0
  onProgress?.(0, file.size)
  while (offset < file.size) {
    if (signal?.aborted) {
      throw new DOMException('Upload aborted', 'AbortError')
    }
    const slice = file.slice(offset, offset + CHUNK)
    const buf = new Uint8Array(await slice.arrayBuffer())
    xxh.update(buf)
    sha.update(buf)
    offset += buf.length
    onProgress?.(offset, file.size)
    // Yield so React can paint progress / handle Stop between multi-MB slices.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  return {
    versionId: xxh.digest('hex').replace(/^0+/, '') || '0',
    sha256: sha.digest('hex'),
  }
}

/** XXH3-128 hex digest with leading zeros stripped (oxen version_id format). */
export async function xxh128File(
  file: File,
  onProgress?: (bytesRead: number, totalBytes: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const { versionId } = await hashFileForUpload(file, onProgress, signal)
  return versionId
}

/** SHA-256 hex digest (authoritative integrity claim for chunked upload). */
export async function sha256File(
  file: File,
  onProgress?: (bytesRead: number, totalBytes: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const { sha256 } = await hashFileForUpload(file, onProgress, signal)
  return sha256
}
