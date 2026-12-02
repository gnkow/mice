/**
 * Best-effort delete of an incomplete oxen version (orphan chunks after abandon TTL).
 * Oxen may return 404 when nothing remains — treat that as already cleaned.
 */

import { env } from '../../shared/index.js'
import { getUpstreamFetch } from './proxyUpstream.js'
import type { ChunkCleanupResult } from '../../audit/lib/uploadAbandon.js'

/** DELETE …/versions/{uploadId} — incomplete upload directory / chunk store. */
export async function deleteOxenIncompleteVersion(input: {
  namespace: string
  repo: string
  uploadId: string
}): Promise<ChunkCleanupResult> {
  const path = `/api/repos/${encodeURIComponent(input.namespace)}/${encodeURIComponent(input.repo)}/versions/${encodeURIComponent(input.uploadId)}`
  try {
    const res = await getUpstreamFetch()(`${env.oxenUpstream}${path}`, {
      method: 'DELETE',
      redirect: 'manual',
    })
    if (res.status === 404 || res.status === 410) return 'missing'
    if (res.ok || res.status === 204) return 'cleaned'
    return 'failed'
  } catch {
    return 'failed'
  }
}
