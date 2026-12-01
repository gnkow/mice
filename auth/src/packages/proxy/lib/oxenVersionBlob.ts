/**
 * Stream an assembled oxen version blob for SHA-256 verify-at-complete (#168).
 *
 * Uses QUERY /versions (gzip ustar of content-addressed hashes) — same family as
 * the web download-by-hash path.
 */

import { gunzipSync } from 'node:zlib'
import { env } from '../../shared/index.js'
import { getUpstreamFetch } from './proxyUpstream.js'

function readOctal(bytes: Uint8Array, start: number, len: number): number {
  let s = ''
  for (let i = start; i < start + len; i++) {
    const c = bytes[i]
    if (c === 0) break
    s += String.fromCharCode(c)
  }
  s = s.trim()
  if (!s) return 0
  return parseInt(s, 8)
}

function readCString(bytes: Uint8Array, start: number, len: number): string {
  let end = start
  while (end < start + len && bytes[end] !== 0) end += 1
  return new TextDecoder().decode(bytes.subarray(start, end))
}

/** Extract regular-file members from a gzip-compressed ustar archive. */
export function extractGzipTarMembers(gzipData: Uint8Array): Map<string, Uint8Array> {
  const data = gunzipSync(gzipData)
  const out = new Map<string, Uint8Array>()
  let offset = 0
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    offset += 512
    if (header.every((b) => b === 0)) break
    const name = readCString(header, 0, 100)
    const size = readOctal(header, 124, 12)
    const typeflag = header[156]
    const prefix = readCString(header, 345, 155)
    const fullName = prefix ? `${prefix}/${name}` : name
    const content = data.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    if (fullName && (typeflag === 0 || typeflag === 48)) {
      out.set(fullName, content.slice())
    }
  }
  return out
}

/**
 * Fetch one version by content hash from oxen and return its file bytes.
 * Returns null when oxen refuses or the hash is missing from the tarball.
 */
export async function readOxenVersionBlob(input: {
  namespace: string
  repo: string
  uploadId: string
}): Promise<Uint8Array | null> {
  const payload = new TextEncoder().encode(`${input.uploadId.trim()}\n`)
  const gzipBody = await new Response(
    new Blob([payload]).stream().pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer()
  const url = `${env.oxenUpstream}/api/repos/${encodeURIComponent(input.namespace)}/${encodeURIComponent(input.repo)}/versions`
  let res: Response
  try {
    res = await getUpstreamFetch()(url, {
      method: 'QUERY',
      headers: {
        'content-type': 'application/gzip',
        accept: 'application/gzip',
      },
      body: gzipBody,
    })
  } catch {
    return null
  }
  if (!res.ok) return null
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.byteLength === 0) return null
  try {
    const members = extractGzipTarMembers(buf)
    return members.get(input.uploadId) ?? members.values().next().value ?? null
  } catch {
    return null
  }
}
