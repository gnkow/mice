import { and, desc, eq, gte, lte, sql } from 'drizzle-orm'
import type { AuditEvent, AuditQuery } from './auditTypes.js'
import { applyAuditQueryFilters } from './auditQueryFilters.js'
import { upcastAuditEvent } from './auditSchema.js'
import { reportAuditDegradation } from './auditOutage.js'
import { currentClock } from '../../shared/index.js'
import { getDb, type Db, type Tx } from '../../../db/database.js'
import { auditQueryIndex, auditQueryIndexCursor } from '../../../db/schema.js'

export type AuditQueryIndexStatus = 'ok' | 'drift' | 'missing'

async function ensureCursorRow(db: Db | Tx = getDb()): Promise<void> {
  await db
    .insert(auditQueryIndexCursor)
    .values({ id: 1, auditSeq: 0, status: 'ok' })
    .onConflictDoNothing()
}

/** Upsert one ledger event into the derived query index (not evidence). */
export async function projectAuditQueryIndex(
  event: AuditEvent,
  ledgerSeq: number,
  db: Db | Tx = getDb(),
): Promise<void> {
  await ensureCursorRow(db)
  await db
    .insert(auditQueryIndex)
    .values({
      eventId: event.id,
      ledgerSeq,
      ts: event.ts,
      action: event.action,
      actorSub: event.actor.sub,
      actorEmail: event.actor.email,
      actorName: event.actor.name,
      via: event.via,
      namespace: event.namespace ?? null,
      repo: event.repo ?? null,
      phase: event.phase ?? null,
      intentId: event.intent_id ?? null,
      event,
    })
    .onConflictDoUpdate({
      target: auditQueryIndex.eventId,
      set: {
        ledgerSeq,
        ts: event.ts,
        action: event.action,
        actorSub: event.actor.sub,
        actorEmail: event.actor.email,
        actorName: event.actor.name,
        via: event.via,
        namespace: event.namespace ?? null,
        repo: event.repo ?? null,
        phase: event.phase ?? null,
        intentId: event.intent_id ?? null,
        event,
      },
    })
  await db
    .update(auditQueryIndexCursor)
    .set({ auditSeq: sql`greatest(${auditQueryIndexCursor.auditSeq}, ${ledgerSeq})` })
    .where(eq(auditQueryIndexCursor.id, 1))
}

export async function getAuditQueryIndexCursor(): Promise<number> {
  await ensureCursorRow()
  const rows = await getDb().select().from(auditQueryIndexCursor).where(eq(auditQueryIndexCursor.id, 1)).limit(1)
  return rows[0]?.auditSeq ?? 0
}

export async function auditQueryIndexStatus(): Promise<{
  status: AuditQueryIndexStatus
  auditSeq: number
  detail?: string
}> {
  await ensureCursorRow()
  const rows = await getDb().select().from(auditQueryIndexCursor).where(eq(auditQueryIndexCursor.id, 1)).limit(1)
  const row = rows[0]
  if (!row) return { status: 'missing', auditSeq: 0 }
  const status = (row.status === 'drift' ? 'drift' : 'ok') as AuditQueryIndexStatus
  return { status, auditSeq: row.auditSeq, ...(row.detail ? { detail: row.detail } : {}) }
}

export async function auditQueryIndexIsHealthy(): Promise<boolean> {
  try {
    const s = await auditQueryIndexStatus()
    return s.status === 'ok'
  } catch {
    return false
  }
}

/**
 * Filtered read from the derived index (newest first). Returns null when the index should not be used
 * so callers fall back to an immudb scan. Evidence/verify never use this path.
 */
export async function queryAuditQueryIndex(q: AuditQuery): Promise<AuditEvent[] | null> {
  if (!(await auditQueryIndexIsHealthy())) return null

  const clauses = []
  if (q.namespace) clauses.push(eq(auditQueryIndex.namespace, q.namespace))
  if (q.repo) clauses.push(eq(auditQueryIndex.repo, q.repo))
  if (q.since) clauses.push(gte(auditQueryIndex.ts, q.since))
  if (q.until) clauses.push(lte(auditQueryIndex.ts, q.until))

  const rows = await getDb()
    .select({ event: auditQueryIndex.event })
    .from(auditQueryIndex)
    .where(clauses.length ? and(...clauses) : undefined)
    .orderBy(desc(auditQueryIndex.ts), desc(auditQueryIndex.ledgerSeq))

  const events = rows.map((r) => upcastAuditEvent(r.event as AuditEvent))
  return applyAuditQueryFilters(events, q)
}

/**
 * Catch-up projector: upserts ledger rows after the cursor into the index.
 * `readAfter` must return each event with its ledger sequence number.
 */
export async function replayAuditQueryIndex(
  readAfter: (
    seq: number,
    limit?: number,
  ) => Promise<{ rows: Array<{ event: AuditEvent; seq: number }>; scannedTo: number }>,
): Promise<number> {
  let projected = 0
  for (let batch = 0; batch < 50; batch++) {
    const cursor = await getAuditQueryIndexCursor()
    const { rows, scannedTo } = await readAfter(cursor, 200)
    if (scannedTo === cursor && rows.length === 0) break
    for (const row of rows) {
      await projectAuditQueryIndex(row.event, row.seq)
      projected += 1
    }
    if (rows.length === 0 && scannedTo !== cursor) {
      await ensureCursorRow()
      await getDb()
        .update(auditQueryIndexCursor)
        .set({ auditSeq: scannedTo })
        .where(eq(auditQueryIndexCursor.id, 1))
    }
    if (scannedTo === cursor) break
  }
  return projected
}

async function markDrift(detail: string): Promise<void> {
  await ensureCursorRow()
  await getDb()
    .update(auditQueryIndexCursor)
    .set({ status: 'drift', checkedAt: new Date(currentClock.now()), detail })
    .where(eq(auditQueryIndexCursor.id, 1))
  await reportAuditDegradation({
    at: currentClock.now(),
    check: 'query_index',
    requestId: `audit-query-index-${currentClock.now()}`,
    detail,
  }).catch((err) => console.error('[mice-auth] audit query index drift alert failed', err))
}

export async function clearAuditQueryIndexDrift(): Promise<void> {
  await ensureCursorRow()
  await getDb()
    .update(auditQueryIndexCursor)
    .set({ status: 'ok', checkedAt: new Date(currentClock.now()), detail: null })
    .where(eq(auditQueryIndexCursor.id, 1))
}

/**
 * Compare index event ids against the ledger. On mismatch marks drift and alerts.
 * Evidence/verify remains immudb-only.
 */
export async function verifyAuditQueryIndex(opts: {
  ledgerEventIds: () => Promise<string[]>
}): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    const ledgerIds = await opts.ledgerEventIds()
    const indexRows = await getDb().select({ eventId: auditQueryIndex.eventId }).from(auditQueryIndex)
    const indexIds = new Set(indexRows.map((r) => r.eventId))
    if (ledgerIds.length !== indexIds.size) {
      const detail = `audit query index count ${indexIds.size} != ledger ${ledgerIds.length}`
      await markDrift(detail)
      return { ok: false, detail }
    }
    for (const id of ledgerIds) {
      if (!indexIds.has(id)) {
        const detail = `audit query index missing ledger event ${id}`
        await markDrift(detail)
        return { ok: false, detail }
      }
    }
    await clearAuditQueryIndexDrift()
    return { ok: true }
  } catch (err) {
    const detail = `audit query index verify failed: ${String(err)}`
    await markDrift(detail).catch(() => undefined)
    return { ok: false, detail }
  }
}
