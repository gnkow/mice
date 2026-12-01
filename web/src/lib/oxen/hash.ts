import { createXXHash128 } from 'hash-wasm'

const CHUNK = 4 * 1024 * 1024

/** XXH3-128 hex digest with leading zeros stripped (oxen version_id format). */
export async function xxh128File(
  file: File,
  onProgress?: (bytesRead: number, totalBytes: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const hasher = await createXXHash128()
  hasher.init()
  let offset = 0
  onProgress?.(0, file.size)
  while (offset < file.size) {
    if (signal?.aborted) {
      throw new DOMException('Upload aborted', 'AbortError')
    }
    const slice = file.slice(offset, offset + CHUNK)
    const buf = new Uint8Array(await slice.arrayBuffer())
    hasher.update(buf)
    offset += buf.length
    onProgress?.(offset, file.size)
    // Yield so React can paint progress / handle Stop between multi-MB slices.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  return hasher.digest('hex').replace(/^0+/, '') || '0'
}
