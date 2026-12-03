/**
 * Deep module: Intent at create / Outcome at complete for chunked uploads (#167).
 *
 * Chunk PUTs are not independent audited mutations — they ride under the upload id
 * recorded on the create Intent. Callers inject a store so tests stay in-memory;
 * #171 abandon TTL lists expired opens and takes them for audited cleanup.
 *
 * #168: optional client SHA-256 claim rides with the open Intent until complete.
 */

import { currentClock } from '../../shared/index.js'

export type UploadIntentRecord = {
  intentId: string
  /** Epoch ms when the create Intent was remembered (TTL base for #171). */
  openedAt: number
  /** Lowercase hex claim from create; verified at complete (#168). */
  sha256Claim?: string
  /** Client-asserted original name from create (#176). */
  clientAssertedName?: string
  /** Client-asserted mtime ISO from create (#176). */
  clientAssertedMtime?: string
}

export type ExpiredUploadEntry = {
  key: string
  intentId: string
  openedAt: number
  sha256Claim?: string
  clientAssertedName?: string
  clientAssertedMtime?: string
}

export type UploadIntentStore = {
  remember(key: string, record: UploadIntentRecord): void | Promise<void>
  /** Remove and return the open Intent for this upload (complete / abandon). */
  take(key: string): UploadIntentRecord | null | Promise<UploadIntentRecord | null>
  /** Open uploads past TTL (does not remove — caller `take`s). */
  listExpired(
    now: number,
    ttlMs: number,
  ): ExpiredUploadEntry[] | Promise<ExpiredUploadEntry[]>
}

/** In-process adapter — fine for single-BFF tests; replace for multi-instance. */
export function createMemoryUploadIntentStore(): UploadIntentStore {
  const map = new Map<string, UploadIntentRecord>()
  return {
    remember(key, record) {
      map.set(key, record)
    },
    take(key) {
      const record = map.get(key) ?? null
      if (record) map.delete(key)
      return record
    },
    listExpired(now, ttlMs) {
      const out: ExpiredUploadEntry[] = []
      if (!(ttlMs > 0)) return out
      for (const [key, record] of map) {
        if (!(record.openedAt > 0) || record.openedAt + ttlMs > now) continue
        out.push({
          key,
          intentId: record.intentId,
          openedAt: record.openedAt,
          ...(record.sha256Claim ? { sha256Claim: record.sha256Claim } : {}),
          ...(record.clientAssertedName
            ? { clientAssertedName: record.clientAssertedName }
            : {}),
          ...(record.clientAssertedMtime
            ? { clientAssertedMtime: record.clientAssertedMtime }
            : {}),
        })
      }
      return out
    },
  }
}

let activeStore: UploadIntentStore = createMemoryUploadIntentStore()

/** Swap the process-wide store (tests / future Postgres adapter). */
export function useUploadIntentStore(store: UploadIntentStore): void {
  activeStore = store
}

export function uploadIntentStore(): UploadIntentStore {
  return activeStore
}

export function uploadAuditKey(namespace: string, repo: string, uploadId: string): string {
  return `${namespace}/${repo}/${uploadId}`
}

/** Inverse of {@link uploadAuditKey} (`namespace/repo/uploadId`). */
export function parseUploadAuditKey(
  key: string,
): { namespace: string; repo: string; uploadId: string } | null {
  const parts = key.split('/').filter(Boolean)
  if (parts.length < 3) return null
  const uploadId = parts[parts.length - 1]!
  const repo = parts[parts.length - 2]!
  const namespace = parts.slice(0, -2).join('/')
  if (!namespace || !repo || !uploadId) return null
  return { namespace, repo, uploadId }
}

export type TransferAuditPlan =
  /** Non-transfer mutation: existing Intent→Outcome per request. */
  | { mode: 'normal' }
  /** Create: append Intent, remember under upload id; success leaves Intent open. */
  | { mode: 'open_intent'; key: string }
  /** Chunk: proxy with no Intent/Outcome. */
  | { mode: 'skip' }
  /** Complete: Outcome linked to the create Intent (optional SHA-256 claim + client meta). */
  | {
      mode: 'link_outcome'
      intentId: string
      sha256Claim?: string
      clientAssertedName?: string
      clientAssertedMtime?: string
    }
  /**
   * User cancel (#189): no new Intent; BFF closes the open create Intent locally.
   */
  | { mode: 'user_cancel'; key: string; uploadId: string }
  /**
   * Complete with no remembered Intent (restart, other instance, pre-#167 create).
   * Fall back to a single-request Intent→Outcome so evidence is not lost.
   */
  | { mode: 'normal' }

/**
 * Decide how the proxy should audit one transfer request.
 * Pure aside from `store.take` on complete.
 */
export async function planTransferAudit(input: {
  transferPhase?: 'create' | 'chunk' | 'complete' | 'cancel' | 'versions.query' | 'read' | null
  uploadId?: string
  namespace?: string
  repo?: string
  store?: UploadIntentStore
}): Promise<Exclude<TransferAuditPlan, never>> {
  const phase = input.transferPhase
  if (
    phase !== 'create' &&
    phase !== 'chunk' &&
    phase !== 'complete' &&
    phase !== 'cancel'
  ) {
    return { mode: 'normal' }
  }
  if (phase === 'chunk') return { mode: 'skip' }

  const uploadId = input.uploadId?.trim()
  const ns = input.namespace?.trim()
  const repo = input.repo?.trim()
  if (!uploadId || !ns || !repo) {
    // Create/complete without a stable upload id cannot span requests — per-request pair.
    return { mode: 'normal' }
  }

  const store = input.store ?? activeStore
  const key = uploadAuditKey(ns, repo, uploadId)

  if (phase === 'create') return { mode: 'open_intent', key }
  if (phase === 'cancel') return { mode: 'user_cancel', key, uploadId }

  const record = await store.take(key)
  if (!record) return { mode: 'normal' }
  return {
    mode: 'link_outcome',
    intentId: record.intentId,
    ...(record.sha256Claim ? { sha256Claim: record.sha256Claim } : {}),
    ...(record.clientAssertedName
      ? { clientAssertedName: record.clientAssertedName }
      : {}),
    ...(record.clientAssertedMtime
      ? { clientAssertedMtime: record.clientAssertedMtime }
      : {}),
  }
}

/** After a successful create (Intent stays open until complete / abandon). */
export async function rememberUploadIntent(
  key: string,
  intentId: string,
  store: UploadIntentStore = activeStore,
  opts?: {
    sha256Claim?: string
    openedAt?: number
    clientAssertedName?: string
    clientAssertedMtime?: string
  },
): Promise<void> {
  await store.remember(key, {
    intentId,
    openedAt: opts?.openedAt ?? currentClock.now(),
    ...(opts?.sha256Claim ? { sha256Claim: opts.sha256Claim } : {}),
    ...(opts?.clientAssertedName ? { clientAssertedName: opts.clientAssertedName } : {}),
    ...(opts?.clientAssertedMtime ? { clientAssertedMtime: opts.clientAssertedMtime } : {}),
  })
}
