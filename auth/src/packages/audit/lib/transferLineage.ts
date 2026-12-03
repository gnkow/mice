/**
 * Deep module: one lineage op per transfer, co-projected with Outcome (#177 / Q7).
 *
 * File digests stay on the Outcome transfer_manifest; lineage stores a digest
 * reference. Projection + lineage insert share one Postgres transaction so they
 * fail closed together under strict.
 */

import { randomBytes } from 'node:crypto'
import { inTransaction, type Tx } from '../../../db/database.js'
import type { AuditActor, AuditEvent, AuditVia } from './auditTypes.js'
import { projectAuditQueryIndex } from './auditQueryIndex.js'
import {
  digestTransferManifest,
  transferLineageDetail,
  type TransferManifest,
} from './transferManifest.js'
import {
  insertLineageOp,
  validateArity,
  type LineageOp,
} from '../../namespaces/lib/lineage.js'

export type TransferLineageWrite = {
  namespace: string
  repo: string
  branch?: string
  actor: AuditActor
  via: AuditVia
  auditEventId?: string
  commitId?: string
  manifest: TransferManifest
}

export type ProjectTransferLineageInput = TransferLineageWrite & {
  event: AuditEvent
  ledgerSeq: number
  /** Test seam: override lineage persist (throws → rolls back projection). */
  putLineage?: (tx: Tx, op: LineageOp) => Promise<void>
}

/** Build the single transfer lineage op (0 inputs / 0 outputs; manifest in detail). */
export function buildTransferLineageOp(
  input: TransferLineageWrite & { id?: string; ts?: string },
): LineageOp {
  const detail = transferLineageDetail(input.manifest)
  const op: LineageOp = {
    id: input.id ?? randomBytes(8).toString('hex'),
    ts: input.ts ?? new Date().toISOString(),
    kind: 'transfer',
    namespace: input.namespace,
    repo: input.repo,
    inputs: [],
    outputs: [],
    source: 'explicit',
    confidence: 'high',
    detail,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.via ? { via: input.via } : {}),
    ...(input.commitId ? { commitId: input.commitId } : {}),
    ...(input.auditEventId ? { auditEventId: input.auditEventId } : {}),
  }
  const arityErr = validateArity(op.kind, op.inputs, op.outputs)
  if (arityErr) throw new Error(`transfer lineage arity: ${arityErr}`)
  return op
}

/**
 * Upsert the Outcome into the query index and insert the transfer lineage op
 * in one transaction. Throws on either failure (both roll back).
 */
export async function projectOutcomeWithTransferLineage(
  input: ProjectTransferLineageInput,
): Promise<LineageOp> {
  const op = buildTransferLineageOp({
    ...input,
    auditEventId: input.auditEventId ?? input.event.id,
  })
  const put = input.putLineage ?? ((tx, lineageOp) => insertLineageOp(lineageOp, tx))

  await inTransaction(async (tx) => {
    await projectAuditQueryIndex(input.event, input.ledgerSeq, tx)
    await put(tx, op)
  })

  return op
}

export { digestTransferManifest, transferLineageDetail }
