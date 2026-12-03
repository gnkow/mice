/**
 * Deep module: Postgres reservation rows for upload stored-bytes quota (#183 / Q13).
 *
 * Admit under namespace FOR UPDATE so concurrent BFF instances serialize.
 * Checks max upload bytes, concurrent reserved sessions, and storage quota
 * (NS/REPO tighter-wins) against instance Settings.
 */

import { and, count, eq, lte, sql } from 'drizzle-orm'
import { getDb, inTransaction } from '../../../db/database.js'
import { namespaces, uploadQuotaReservations } from '../../../db/schema.js'
import { DEFAULT_UPLOAD_ABANDON_TTL_MS } from './uploadAbandon.js'
import { getTransferLimits, type TransferLimits } from './transferLimits.js'
import {
  CONCURRENT_UPLOADS_EXCEEDED,
  STORAGE_QUOTA_EXCEEDED,
  UPLOAD_TOO_LARGE,
  exceedsLimit,
  tighterLimit,
} from './uploadQuota.js'

export type UploadQuotaState = 'reserved' | 'committed' | 'released' | 'abandoned'

export type ReserveUploadQuotaInput = {
  namespaceId: string
  repositoryId: string
  uploadId: string
  reservedBytes: number
  intentId?: string | null
  /** Epoch ms; defaults to now + abandon TTL. */
  now?: number
  ttlMs?: number
  /** Injected limits for tests; otherwise Settings singleton. */
  limits?: TransferLimits
}

export type ReserveUploadQuotaResult =
  | { ok: true; id: string; usedBytes: number; limitBytes: number | null }
  | {
      ok: false
      code: typeof STORAGE_QUOTA_EXCEEDED
      scope: 'namespace' | 'repository'
      usedBytes: number
      limitBytes: number
      requestedBytes: number
    }
  | {
      ok: false
      code: typeof UPLOAD_TOO_LARGE
      scope: 'namespace' | 'repository'
      limitBytes: number
      requestedBytes: number
    }
  | {
      ok: false
      code: typeof CONCURRENT_UPLOADS_EXCEEDED
      scope: 'namespace' | 'repository'
      limit: number
      current: number
    }
  | { ok: false; code: 'namespace_missing' }

function countingBytesSql() {
  return sql<number>`coalesce(sum(
    case
      when ${uploadQuotaReservations.state} = 'reserved' then ${uploadQuotaReservations.reservedBytes}
      when ${uploadQuotaReservations.state} = 'committed' then coalesce(
        ${uploadQuotaReservations.committedBytes},
        ${uploadQuotaReservations.reservedBytes}
      )
      else 0
    end
  ), 0)::bigint`
}

/** Sum of reserved + committed bytes for a namespace (history included). */
export async function namespaceQuotaUsedBytes(namespaceId: string): Promise<number> {
  const rows = await getDb()
    .select({ used: countingBytesSql() })
    .from(uploadQuotaReservations)
    .where(eq(uploadQuotaReservations.namespaceId, namespaceId))
  return Number(rows[0]?.used ?? 0)
}

/** Sum of reserved + committed bytes for a repository. */
export async function repositoryQuotaUsedBytes(repositoryId: string): Promise<number> {
  const rows = await getDb()
    .select({ used: countingBytesSql() })
    .from(uploadQuotaReservations)
    .where(eq(uploadQuotaReservations.repositoryId, repositoryId))
  return Number(rows[0]?.used ?? 0)
}

function maxUploadRefuse(
  requestedBytes: number,
  limits: TransferLimits,
): Extract<ReserveUploadQuotaResult, { ok: false; code: typeof UPLOAD_TOO_LARGE }> | null {
  const ns = limits.nsMaxUploadBytes
  const repo = limits.repoMaxUploadBytes
  if (ns != null && exceedsLimit(requestedBytes, ns)) {
    return {
      ok: false,
      code: UPLOAD_TOO_LARGE,
      scope: 'namespace',
      limitBytes: ns,
      requestedBytes,
    }
  }
  if (repo != null && exceedsLimit(requestedBytes, repo)) {
    return {
      ok: false,
      code: UPLOAD_TOO_LARGE,
      scope: 'repository',
      limitBytes: repo,
      requestedBytes,
    }
  }
  return null
}

/**
 * Insert a reservation if Settings admit max bytes, concurrency, and storage.
 * Idempotent on (repository_id, upload_id) while still reserved/committed.
 */
export async function reserveUploadQuota(
  input: ReserveUploadQuotaInput,
): Promise<ReserveUploadQuotaResult> {
  const nowMs = input.now ?? Date.now()
  const ttlMs =
    input.ttlMs ?? Number(process.env.UPLOAD_ABANDON_TTL_MS ?? DEFAULT_UPLOAD_ABANDON_TTL_MS)
  const limits = input.limits ?? (await getTransferLimits())
  const expiresAt = new Date(nowMs + (ttlMs > 0 ? ttlMs : DEFAULT_UPLOAD_ABANDON_TTL_MS))
  const at = new Date(nowMs)

  const tooLarge = maxUploadRefuse(input.reservedBytes, limits)
  if (tooLarge) return tooLarge

  const storageLimit = tighterLimit(limits.nsStorageQuotaBytes, limits.repoStorageQuotaBytes)
  const nsConcurrentLimit = limits.nsMaxConcurrentUploads
  const repoConcurrentLimit = limits.repoMaxConcurrentUploads

  return inTransaction(async (tx) => {
    const nsRows = await tx
      .select({ id: namespaces.id })
      .from(namespaces)
      .where(eq(namespaces.id, input.namespaceId))
      .for('update')
    if (!nsRows[0]) return { ok: false as const, code: 'namespace_missing' as const }

    const existing = await tx
      .select()
      .from(uploadQuotaReservations)
      .where(
        and(
          eq(uploadQuotaReservations.repositoryId, input.repositoryId),
          eq(uploadQuotaReservations.uploadId, input.uploadId),
        ),
      )
      .limit(1)
    const prior = existing[0]
    if (prior && (prior.state === 'reserved' || prior.state === 'committed')) {
      const usedRows = await tx
        .select({ used: countingBytesSql() })
        .from(uploadQuotaReservations)
        .where(eq(uploadQuotaReservations.namespaceId, input.namespaceId))
      return {
        ok: true as const,
        id: prior.id,
        usedBytes: Number(usedRows[0]?.used ?? 0),
        limitBytes: storageLimit,
      }
    }

    const [nsReserved] = await tx
      .select({ n: count() })
      .from(uploadQuotaReservations)
      .where(
        and(
          eq(uploadQuotaReservations.namespaceId, input.namespaceId),
          eq(uploadQuotaReservations.state, 'reserved'),
        ),
      )
    const nsOpen = Number(nsReserved?.n ?? 0)
    if (nsOpen >= nsConcurrentLimit) {
      return {
        ok: false as const,
        code: CONCURRENT_UPLOADS_EXCEEDED,
        scope: 'namespace' as const,
        limit: nsConcurrentLimit,
        current: nsOpen,
      }
    }

    const [repoReserved] = await tx
      .select({ n: count() })
      .from(uploadQuotaReservations)
      .where(
        and(
          eq(uploadQuotaReservations.repositoryId, input.repositoryId),
          eq(uploadQuotaReservations.state, 'reserved'),
        ),
      )
    const repoOpen = Number(repoReserved?.n ?? 0)
    if (repoOpen >= repoConcurrentLimit) {
      return {
        ok: false as const,
        code: CONCURRENT_UPLOADS_EXCEEDED,
        scope: 'repository' as const,
        limit: repoConcurrentLimit,
        current: repoOpen,
      }
    }

    const nsUsedRows = await tx
      .select({ used: countingBytesSql() })
      .from(uploadQuotaReservations)
      .where(eq(uploadQuotaReservations.namespaceId, input.namespaceId))
    const nsUsed = Number(nsUsedRows[0]?.used ?? 0)

    const repoUsedRows = await tx
      .select({ used: countingBytesSql() })
      .from(uploadQuotaReservations)
      .where(eq(uploadQuotaReservations.repositoryId, input.repositoryId))
    const repoUsed = Number(repoUsedRows[0]?.used ?? 0)

    if (
      limits.nsStorageQuotaBytes != null &&
      nsUsed + input.reservedBytes > limits.nsStorageQuotaBytes
    ) {
      return {
        ok: false as const,
        code: STORAGE_QUOTA_EXCEEDED,
        scope: 'namespace' as const,
        usedBytes: nsUsed,
        limitBytes: limits.nsStorageQuotaBytes,
        requestedBytes: input.reservedBytes,
      }
    }
    if (
      limits.repoStorageQuotaBytes != null &&
      repoUsed + input.reservedBytes > limits.repoStorageQuotaBytes
    ) {
      return {
        ok: false as const,
        code: STORAGE_QUOTA_EXCEEDED,
        scope: 'repository' as const,
        usedBytes: repoUsed,
        limitBytes: limits.repoStorageQuotaBytes,
        requestedBytes: input.reservedBytes,
      }
    }

    if (prior) {
      const [updated] = await tx
        .update(uploadQuotaReservations)
        .set({
          reservedBytes: input.reservedBytes,
          committedBytes: null,
          state: 'reserved',
          intentId: input.intentId ?? prior.intentId,
          updatedAt: at,
          expiresAt,
        })
        .where(eq(uploadQuotaReservations.id, prior.id))
        .returning()
      return {
        ok: true as const,
        id: updated!.id,
        usedBytes: nsUsed + input.reservedBytes,
        limitBytes: storageLimit,
      }
    }

    const [row] = await tx
      .insert(uploadQuotaReservations)
      .values({
        namespaceId: input.namespaceId,
        repositoryId: input.repositoryId,
        uploadId: input.uploadId,
        reservedBytes: input.reservedBytes,
        committedBytes: null,
        state: 'reserved',
        intentId: input.intentId ?? null,
        createdAt: at,
        updatedAt: at,
        expiresAt,
      })
      .returning()

    return {
      ok: true as const,
      id: row!.id,
      usedBytes: nsUsed + input.reservedBytes,
      limitBytes: storageLimit,
    }
  })
}

/** Mark reservation committed (complete success). Uses reserved_bytes when actual omitted. */
export async function commitUploadQuota(input: {
  repositoryId: string
  uploadId: string
  committedBytes?: number
}): Promise<boolean> {
  const at = new Date()
  return inTransaction(async (tx) => {
    const rows = await tx
      .select()
      .from(uploadQuotaReservations)
      .where(
        and(
          eq(uploadQuotaReservations.repositoryId, input.repositoryId),
          eq(uploadQuotaReservations.uploadId, input.uploadId),
          eq(uploadQuotaReservations.state, 'reserved'),
        ),
      )
      .for('update')
    const row = rows[0]
    if (!row) return false
    await tx
      .update(uploadQuotaReservations)
      .set({
        state: 'committed',
        committedBytes: input.committedBytes ?? row.reservedBytes,
        updatedAt: at,
      })
      .where(eq(uploadQuotaReservations.id, row.id))
    return true
  })
}

async function setTerminalState(input: {
  repositoryId: string
  uploadId: string
  state: 'released' | 'abandoned'
}): Promise<boolean> {
  const at = new Date()
  const rows = await getDb()
    .update(uploadQuotaReservations)
    .set({
      state: input.state,
      updatedAt: at,
    })
    .where(
      and(
        eq(uploadQuotaReservations.repositoryId, input.repositoryId),
        eq(uploadQuotaReservations.uploadId, input.uploadId),
        eq(uploadQuotaReservations.state, 'reserved'),
      ),
    )
    .returning({ id: uploadQuotaReservations.id })
  return rows.length > 0
}

/** Release reservation (create/complete failure). */
export async function releaseUploadQuota(input: {
  repositoryId: string
  uploadId: string
}): Promise<boolean> {
  return setTerminalState({ ...input, state: 'released' })
}

/** Abandon reservation (TTL sweep). */
export async function abandonUploadQuota(input: {
  repositoryId: string
  uploadId: string
}): Promise<boolean> {
  return setTerminalState({ ...input, state: 'abandoned' })
}

/** Resolve display names then abandon (upload abandon sweep). */
export async function abandonUploadQuotaForDisplay(input: {
  namespace: string
  repo: string
  uploadId: string
}): Promise<boolean> {
  const { readRepository } = await import('../../authz/stores.js')
  const row = await readRepository(input.namespace, input.repo)
  if (!row) return false
  return abandonUploadQuota({ repositoryId: row.id, uploadId: input.uploadId })
}

/** Release past-expires reserved rows whose in-memory Intent may have been lost. */
export async function sweepExpiredUploadQuota(nowMs: number = Date.now()): Promise<number> {
  const at = new Date(nowMs)
  const rows = await getDb()
    .update(uploadQuotaReservations)
    .set({ state: 'abandoned', updatedAt: at })
    .where(
      and(
        eq(uploadQuotaReservations.state, 'reserved'),
        lte(uploadQuotaReservations.expiresAt, at),
      ),
    )
    .returning({ id: uploadQuotaReservations.id })
  return rows.length
}
