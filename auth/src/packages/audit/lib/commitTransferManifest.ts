/**
 * Deep module: commit-level transfer manifest for CLI push/clone (#186 / #187 / Q25).
 *
 * After a BFF-mediated push or clone completes, the BFF inspects the commit tree
 * and records the same mice.transfer_manifest.v1 shape used by browser transfers.
 * Tree listing is injectable so HTTP tests do not materialize oxen clones.
 */

import {
  listCommitTree,
  type ManifestEntry,
} from '../../authentication/lib/signing/mergeManifest.js'
import {
  TRANSFER_MANIFEST_SCHEMA,
  type TransferManifest,
  type TransferManifestKind,
} from './transferManifest.js'

export type CommitTransferKind = Extract<TransferManifestKind, 'cli_push' | 'cli_clone'>

export type CommitTreeEntry = { path: string; sha256: string }

export type CommitTreeLister = (
  namespace: string,
  repo: string,
  commitId: string,
) => Promise<CommitTreeEntry[]>

let activeLister: CommitTreeLister | null = null

/** Test / ops seam: swap the tree walker (null restores default materialize). */
export function useCommitTreeLister(lister: CommitTreeLister | null): void {
  activeLister = lister
}

export function commitTreeLister(): CommitTreeLister {
  return activeLister ?? defaultCommitTreeLister
}

async function defaultCommitTreeLister(
  namespace: string,
  repo: string,
  commitId: string,
): Promise<CommitTreeEntry[]> {
  const entries: ManifestEntry[] = await listCommitTree(namespace, repo, commitId)
  return entries.map((e) => ({
    path: e.path.replace(/^\/+/, ''),
    sha256: e.contentHash.trim().toLowerCase(),
  }))
}

/** Build a transfer_manifest from a flat commit tree (paths + SHA-256). */
export function buildCommitTransferManifest(input: {
  kind: CommitTransferKind
  entries: CommitTreeEntry[]
}): TransferManifest {
  const files = [...input.entries]
    .map((e) => ({
      path: e.path.replace(/^\/+/, ''),
      sha256: e.sha256.trim().toLowerCase(),
    }))
    .filter((e) => e.path && /^[0-9a-f]{64}$/.test(e.sha256))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((e) => ({
      path: e.path,
      sha256: e.sha256,
      client_asserted: { name: e.path.split('/').pop() || e.path },
    }))

  return {
    schema: TRANSFER_MANIFEST_SCHEMA,
    kind: input.kind,
    files,
  }
}

/** List the commit tree and build a cli_push / cli_clone transfer manifest. */
export async function deriveCommitTransferManifest(input: {
  kind: CommitTransferKind
  namespace: string
  repo: string
  commitId: string
  listTree?: CommitTreeLister
}): Promise<TransferManifest> {
  const commitId = input.commitId.trim()
  if (!commitId) throw new Error('commit id required for commit transfer manifest')
  const listTree = input.listTree ?? commitTreeLister()
  const entries = await listTree(input.namespace, input.repo, commitId)
  return buildCommitTransferManifest({ kind: input.kind, entries })
}
