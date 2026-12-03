/**
 * Deep module: explicit user cancel of an in-flight chunked upload (#189).
 *
 * Distinct from TTL abandon (#171): Cancel closes the open create Intent with a
 * "canceled" Outcome and cleans orphan chunks immediately. Stop/Resume must not
 * call this.
 */

import { EMPTY_AUDIT_CHANGE } from './auditChange.js'
import type { AuditActor, AuditInput, AuditVia } from './auditTypes.js'
import {
  parseUploadAuditKey,
  uploadAuditKey,
  type UploadIntentStore,
} from './chunkedUploadAudit.js'
import type { ChunkCleanupRef, ChunkCleanupResult } from './uploadAbandon.js'

export const UPLOAD_CANCELED_FAILURE_CLASS = 'transfer.upload_canceled' as const

/** Detail fields for the canceled Outcome (linked to the create Intent). */
export function cancelOutcomeDetail(input: {
  uploadId: string
  openedAt: number
  canceledAt: number
  chunks: ChunkCleanupResult
}): Record<string, unknown> {
  return {
    failure_class: UPLOAD_CANCELED_FAILURE_CLASS,
    upload_id: input.uploadId,
    opened_at: new Date(input.openedAt).toISOString(),
    canceled_at: new Date(input.canceledAt).toISOString(),
    chunks: input.chunks,
  }
}

export type CancelOpenUploadDeps = {
  store: UploadIntentStore
  now: () => number
  appendOutcome: (intentId: string, partial: AuditInput) => Promise<unknown>
  cleanupChunks: (ref: ChunkCleanupRef) => Promise<ChunkCleanupResult>
  /** Release Postgres quota reservation (#183); best-effort. */
  releaseQuota?: (ref: ChunkCleanupRef) => Promise<void>
}

export type CancelOpenUploadResult =
  | {
      ok: true
      intentId: string
      chunks: ChunkCleanupResult
    }
  | { ok: false; code: 'not_found' }

/**
 * Take the open create Intent for this upload, clean chunks, write canceled Outcome.
 * Idempotent when no open Intent remains (complete / prior cancel / TTL abandon).
 */
export async function cancelOpenUpload(input: {
  namespace: string
  repo: string
  uploadId: string
  actor: AuditActor
  via: AuditVia
  method?: string
  path?: string
  deps: CancelOpenUploadDeps
}): Promise<CancelOpenUploadResult> {
  const key = uploadAuditKey(input.namespace, input.repo, input.uploadId)
  const taken = await input.deps.store.take(key)
  if (!taken) return { ok: false, code: 'not_found' }

  const parsed = parseUploadAuditKey(key) ?? {
    namespace: input.namespace,
    repo: input.repo,
    uploadId: input.uploadId,
  }

  let chunks: ChunkCleanupResult = 'failed'
  try {
    chunks = await input.deps.cleanupChunks(parsed)
  } catch {
    chunks = 'failed'
  }

  if (input.deps.releaseQuota) {
    try {
      await input.deps.releaseQuota(parsed)
    } catch {
      /* best-effort; TTL sweep is the safety net */
    }
  }

  const at = input.deps.now()
  const path =
    input.path ??
    `/api/repos/${parsed.namespace}/${parsed.repo}/versions/${parsed.uploadId}/cancel`
  await input.deps.appendOutcome(taken.intentId, {
    actor: input.actor,
    via: input.via,
    method: input.method ?? 'POST',
    path,
    status: 200,
    action: 'commit.upload',
    namespace: parsed.namespace,
    repo: parsed.repo,
    change: EMPTY_AUDIT_CHANGE,
    message: 'Upload canceled by user',
    detail: cancelOutcomeDetail({
      uploadId: parsed.uploadId,
      openedAt: taken.openedAt,
      canceledAt: at,
      chunks,
    }),
  })

  return { ok: true, intentId: taken.intentId, chunks }
}
