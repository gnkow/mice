import { and, eq } from 'drizzle-orm'
import { signatureStore } from '../../authentication/signing.js'
import { getCommitQc, listCommitQcForRepo } from './commitQcStore.js'
import { getDb } from '../../../db/database.js'
import { signatureIndex } from '../../../db/schema.js'
import {
  getMergeRequest,
  listMergeRequests,
  type MergeRequestRecord,
} from './mergeRequestStore.js'

// Read-only: revoking / reverting signatures is no longer a product feature.
// Historical revocation ledger rows remain readable so past signatures still
// resolve as revoked (see signatureStore.listRevokedSignatureIds).

/** @deprecated ADR 0009: Invalid is soft; complete no longer refuses on Invalid. */
export async function anyCommitQcFailed(
  repositoryId: string,
  commitIds: string[],
): Promise<boolean> {
  for (const id of commitIds) {
    if ((await getCommitQc(repositoryId, id)) === 'invalid') return true
  }
  return false
}

export type ResolvedSignatureRef = {
  signatureId: string
  revoked: boolean
}

/**
 * Locate the approval signature that completed this merge request (heads match).
 * Uses the SQL signature_index (not a full ledger walk per candidate) so Merged-tab
 * list enrichment stays fast (#93).
 */
export async function resolveSignatureForMergeRequest(
  mr: Pick<
    MergeRequestRecord,
    'namespace' | 'repo' | 'expectedSourceHead' | 'expectedTargetHead' | 'mergeCommitId' | 'id'
  >,
  revokedIds?: Set<string>,
): Promise<ResolvedSignatureRef | null> {
  const rows = await getDb()
    .select({
      signatureId: signatureIndex.signatureId,
      signedAt: signatureIndex.signedAt,
    })
    .from(signatureIndex)
    .where(
      and(
        eq(signatureIndex.repo, `${mr.namespace}/${mr.repo}`),
        eq(signatureIndex.sourceHead, mr.expectedSourceHead),
        eq(signatureIndex.targetHead, mr.expectedTargetHead),
      ),
    )
  if (rows.length === 0) return null
  const revoked = revokedIds ?? (await (await signatureStore()).listRevokedSignatureIds())
  // Prefer a still-active signature; then the newest match.
  rows.sort((a, b) => (a.signedAt < b.signedAt ? 1 : -1))
  let best: ResolvedSignatureRef | null = null
  for (const row of rows) {
    const ref = {
      signatureId: row.signatureId,
      revoked: revoked.has(row.signatureId),
    }
    if (!best || (best.revoked && !ref.revoked)) best = ref
    if (!ref.revoked) break
  }
  return best
}

/**
 * Signature that covers a commit (via QC merge-request link, QC.signatureId
 * from mark-validated blessing, or tip binding).
 * Used by validated-branch history and the covering-signature endpoint.
 */
export async function resolveSignatureCoveringCommit(input: {
  repositoryId: string
  namespace: string
  repo: string
  commitId: string
}): Promise<ResolvedSignatureRef | null> {
  const commitId = input.commitId.trim()
  if (!commitId) return null
  const revoked = await (await signatureStore()).listRevokedSignatureIds()

  const qcRows = await listCommitQcForRepo(input.repositoryId)
  const qc = qcRows.find((r) => r.commitId === commitId)
  if (qc?.mergeRequestId) {
    const mr = await getMergeRequest(qc.mergeRequestId)
    if (mr) {
      const viaMr = await resolveSignatureForMergeRequest(mr, revoked)
      if (viaMr) return viaMr
    }
  }
  if (qc?.signatureId) {
    return { signatureId: qc.signatureId, revoked: revoked.has(qc.signatureId) }
  }

  // Merge commit id on a merged MR.
  for (const mr of await listMergeRequests(input.repositoryId)) {
    if (mr.status === 'merged' && mr.mergeCommitId === commitId) {
      const viaMr = await resolveSignatureForMergeRequest(mr, revoked)
      if (viaMr) return viaMr
    }
  }

  const store = await signatureStore()
  const tipHits = await store.find({
    repo: `${input.namespace}/${input.repo}`,
    commit: commitId,
  })
  for (const row of tipHits) {
    return { signatureId: row.id, revoked: revoked.has(row.id) }
  }
  return null
}
