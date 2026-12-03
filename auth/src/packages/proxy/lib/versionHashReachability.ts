/**
 * Deep module: content-hash download scoped to the named repository (#185 / Q22).
 *
 * QUERY /versions and GET /versions/{hash} must not stream a blob that exists
 * only in another repo. Reachability is probed via oxen
 * GET …/versions/{hash}/metadata on the physical namespace/repo before proxying.
 */

import { gunzipSync } from 'node:zlib'
import { env } from '../../shared/index.js'
import { getUpstreamFetch } from './proxyUpstream.js'

export const HASH_NOT_IN_REPOSITORY = 'hash_not_in_repository' as const
export const HASH_LIST_INVALID = 'hash_list_invalid' as const

export type ParseGzipHashListResult =
  | { ok: true; hashes: string[] }
  | { ok: false; error: string }

export type HashReachabilityProbe = (input: {
  namespace: string
  repo: string
  hash: string
}) => Promise<boolean>

export type HashReachabilityResult =
  | { ok: true }
  | { ok: false; code: typeof HASH_NOT_IN_REPOSITORY; hash: string }
  | { ok: false; code: typeof HASH_LIST_INVALID; error: string }

/** Decode gzip line-delimited content hashes (oxen QUERY /versions body). */
export function parseGzipHashList(gzipBody: ArrayBuffer | Uint8Array): ParseGzipHashListResult {
  let text: string
  try {
    const bytes = gzipBody instanceof Uint8Array ? gzipBody : new Uint8Array(gzipBody)
    text = gunzipSync(bytes).toString('utf8')
  } catch {
    return { ok: false, error: 'Version hash list must be gzip-compressed text' }
  }
  const hashes = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (hashes.length === 0) {
    return { ok: false, error: 'Version hash list must include at least one hash' }
  }
  return { ok: true, hashes }
}

/**
 * Admit only when every hash is reachable from the named repository.
 * First unreachable hash wins the refusal.
 */
export async function assertHashesReachableInRepo(input: {
  namespace: string
  repo: string
  hashes: string[]
  probe: HashReachabilityProbe
}): Promise<HashReachabilityResult> {
  if (input.hashes.length === 0) {
    return { ok: false, code: HASH_LIST_INVALID, error: 'Version hash list must include at least one hash' }
  }
  for (const hash of input.hashes) {
    const reachable = await input.probe({
      namespace: input.namespace,
      repo: input.repo,
      hash,
    })
    if (!reachable) {
      return { ok: false, code: HASH_NOT_IN_REPOSITORY, hash }
    }
  }
  return { ok: true }
}

/** Live oxen probe: metadata 200 means the hash belongs to this repo's version store. */
export async function probeOxenVersionHashReachable(input: {
  namespace: string
  repo: string
  hash: string
}): Promise<boolean> {
  const url =
    `${env.oxenUpstream}/api/repos/` +
    `${encodeURIComponent(input.namespace)}/${encodeURIComponent(input.repo)}` +
    `/versions/${encodeURIComponent(input.hash)}/metadata`
  try {
    const res = await getUpstreamFetch()(url, { method: 'GET' })
    return res.ok
  } catch {
    return false
  }
}

/** Parse body + probe each hash against the physical repo. */
export async function assertVersionQueryHashesReachable(input: {
  namespace: string
  repo: string
  gzipBody: ArrayBuffer | Uint8Array
  probe?: HashReachabilityProbe
}): Promise<HashReachabilityResult> {
  const parsed = parseGzipHashList(input.gzipBody)
  if (!parsed.ok) {
    return { ok: false, code: HASH_LIST_INVALID, error: parsed.error }
  }
  return assertHashesReachableInRepo({
    namespace: input.namespace,
    repo: input.repo,
    hashes: parsed.hashes,
    probe: input.probe ?? probeOxenVersionHashReachable,
  })
}

/**
 * Oxen content hashes are hex (xxh3-128 style). Used to distinguish
 * GET /versions/{hash} from GET /versions/{revision}/… path downloads.
 */
export function looksLikeOxenContentHash(segment: string): boolean {
  return /^[0-9a-fA-F]{16,}$/.test(segment)
}

/**
 * When pathname is a single-segment version download by content hash
 * (`/api/repos/…/versions/{hash}`), return that hash. Skips metadata,
 * multi-segment revision/path downloads, and upload-session paths.
 */
export function contentHashFromVersionsDownloadPath(pathname: string): string | null {
  const m = pathname
    .replace(/\/+$/, '')
    .match(/^\/api\/repos\/[^/]+\/[^/]+\/versions\/([^/]+)$/)
  if (!m) return null
  const segment = decodeURIComponent(m[1]!)
  if (segment === 'uploads' || segment === 'batch-download') return null
  if (!looksLikeOxenContentHash(segment)) return null
  return segment
}
