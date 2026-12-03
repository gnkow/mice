/**
 * Deep module: incomplete upload TTL abandon (#171 / Q18).
 *
 * Past-TTL open upload Intents get an audited "abandoned" Outcome (carve-out from
 * retain-forever for incomplete transfers) and orphan-chunk cleanup via an injected port.
 */

import { EMPTY_AUDIT_CHANGE } from './auditChange.js'
import type { AuditActor, AuditInput } from './auditTypes.js'
import {
  parseUploadAuditKey,
  type UploadIntentStore,
} from './chunkedUploadAudit.js'

export const UPLOAD_ABANDONED_FAILURE_CLASS = 'transfer.upload_abandoned' as const

/** Default: 24h from create remember. Overridable via env / schedule deps. */
export const DEFAULT_UPLOAD_ABANDON_TTL_MS = 24 * 60 * 60 * 1000

export type ChunkCleanupResult = 'cleaned' | 'missing' | 'failed'

export type ChunkCleanupRef = {
  namespace: string
  repo: string
  uploadId: string
}

/** True when the open upload has aged past the TTL. */
export function isUploadExpired(openedAt: number, now: number, ttlMs: number): boolean {
  if (!(ttlMs > 0) || !(openedAt > 0)) return false
  return openedAt + ttlMs <= now
}

/** Detail fields for the abandoned Outcome (linked to the create Intent). */
export function abandonOutcomeDetail(input: {
  uploadId: string
  openedAt: number
  abandonedAt: number
  chunks: ChunkCleanupResult
}): Record<string, unknown> {
  return {
    failure_class: UPLOAD_ABANDONED_FAILURE_CLASS,
    upload_id: input.uploadId,
    opened_at: new Date(input.openedAt).toISOString(),
    abandoned_at: new Date(input.abandonedAt).toISOString(),
    chunks: input.chunks,
  }
}

export type AbandonSweepDeps = {
  store: UploadIntentStore
  now: () => number
  ttlMs: number
  appendOutcome: (intentId: string, partial: AuditInput) => Promise<unknown>
  cleanupChunks: (ref: ChunkCleanupRef) => Promise<ChunkCleanupResult>
  systemActor: AuditActor
  /** Release Postgres quota reservation (#183); best-effort. */
  releaseQuota?: (ref: ChunkCleanupRef) => Promise<void>
}

export type AbandonSweepResult = {
  abandoned: number
  cleaned: number
}

/**
 * Take every past-TTL open upload Intent, write an abandoned Outcome, clean chunks.
 * Safe to call on an interval; time is injectable for tests.
 */
export async function sweepAbandonedUploads(
  deps: AbandonSweepDeps,
): Promise<AbandonSweepResult> {
  const at = deps.now()
  const expired = await deps.store.listExpired(at, deps.ttlMs)
  let abandoned = 0
  let cleaned = 0

  for (const entry of expired) {
    const taken = await deps.store.take(entry.key)
    if (!taken) continue
    const parsed = parseUploadAuditKey(entry.key)
    if (!parsed) continue

    let chunks: ChunkCleanupResult = 'failed'
    try {
      chunks = await deps.cleanupChunks(parsed)
      if (chunks === 'cleaned') cleaned += 1
    } catch {
      chunks = 'failed'
    }

    if (deps.releaseQuota) {
      try {
        await deps.releaseQuota(parsed)
      } catch {
        /* best-effort; expiry sweep is the safety net */
      }
    }

    const openedAt = taken.openedAt
    await deps.appendOutcome(taken.intentId, {
      actor: deps.systemActor,
      via: 'system',
      method: 'SYSTEM',
      path: `/api/repos/${parsed.namespace}/${parsed.repo}/versions/${parsed.uploadId}/complete`,
      status: 410,
      action: 'commit.upload',
      namespace: parsed.namespace,
      repo: parsed.repo,
      change: EMPTY_AUDIT_CHANGE,
      message: 'Upload abandoned after TTL',
      detail: abandonOutcomeDetail({
        uploadId: parsed.uploadId,
        openedAt,
        abandonedAt: at,
        chunks,
      }),
    })
    abandoned += 1
  }

  return { abandoned, cleaned }
}

export type AbandonScheduleDeps = {
  sweep?: (deps: AbandonSweepDeps) => Promise<AbandonSweepResult>
  deps: AbandonSweepDeps
  /** When false, skip the interval timer (tests drive `tick` directly). */
  poll?: boolean
  intervalMs?: number
}

/** Periodic abandon sweep for incomplete chunked uploads. */
export function startUploadAbandonSchedule(opts: AbandonScheduleDeps) {
  const intervalMs = opts.intervalMs ?? 5 * 60 * 1000
  const sweep = opts.sweep ?? sweepAbandonedUploads
  const tick = async () => sweep(opts.deps)
  const safe = () => {
    void tick().catch((err) => console.error('[mice-auth] upload abandon sweep failed', err))
  }
  const timer = opts.poll === false ? undefined : setInterval(safe, intervalMs)
  timer?.unref()
  if (opts.poll !== false) safe()
  return { tick, stop: () => clearInterval(timer) }
}
