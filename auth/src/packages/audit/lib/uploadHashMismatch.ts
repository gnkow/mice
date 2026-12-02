/**
 * Deep module: hash-mismatch integrity failure (#169 / Q24).
 *
 * When claimed and verified SHA-256 disagree: fail complete (no override),
 * write a failure-class Outcome tied to the create Intent, notify instance admins.
 */

export const HASH_MISMATCH_FAILURE_CLASS = 'integrity.hash_mismatch' as const

export type HashMismatchNotifyEvent = {
  id: string
  category: 'security'
  title: string
  summary: string
  href?: string
  audience: 'personal'
  recipients: Array<{ iss: string; sub: string }>
  createdAt: string
  resource?: { namespace?: string; repo?: string; type?: string; id?: string }
}

/** Detail fields for the failure Outcome (linked to the create Intent). */
export function hashMismatchOutcomeDetail(input: {
  digest: string
  claim: string
  uploadId?: string
}): Record<string, unknown> {
  return {
    failure_class: HASH_MISMATCH_FAILURE_CLASS,
    sha256: input.digest,
    sha256_claim: input.claim,
    sha256_ok: false,
    ...(input.uploadId ? { upload_id: input.uploadId } : {}),
  }
}

/** Admin-facing notification payload (security category → instance admins). */
export function hashMismatchNotification(input: {
  at: number
  namespace: string
  repo: string
  uploadId: string
  claim: string
  digest: string
  admins: Array<{ iss: string; sub: string }>
}): HashMismatchNotifyEvent {
  const day = new Date(input.at).toISOString().slice(0, 10)
  return {
    id: `upload-hash-mismatch:${day}:${input.namespace}/${input.repo}:${input.uploadId}`,
    category: 'security',
    title: 'Upload integrity failure',
    summary: `SHA-256 mismatch on ${input.namespace}/${input.repo} upload ${input.uploadId.slice(0, 12)}… (claimed ${input.claim.slice(0, 12)}…, verified ${input.digest.slice(0, 12)}…). Upload refused; no override.`,
    href: '/audit?action=commit.upload',
    audience: 'personal',
    recipients: input.admins,
    createdAt: new Date(input.at).toISOString(),
    resource: {
      namespace: input.namespace,
      repo: input.repo,
      type: 'upload',
      id: input.uploadId,
    },
  }
}

type MismatchAlertDeps = {
  listAdmins: () => Promise<Array<{ iss: string; sub: string }>>
  notify: (event: HashMismatchNotifyEvent) => Promise<void>
  now?: () => number
}

let alertDeps: MismatchAlertDeps | null = null

/** Boot / tests wire admin listing + notify so audit stays free of notifications imports. */
export function initUploadHashMismatchAlert(deps: MismatchAlertDeps): void {
  alertDeps = deps
}

/** Notify instance admins of a hash mismatch (best-effort; never throws to caller). */
export async function alertUploadHashMismatch(input: {
  namespace: string
  repo: string
  uploadId: string
  claim: string
  digest: string
}): Promise<void> {
  if (!alertDeps) return
  try {
    const admins = await alertDeps.listAdmins()
    if (admins.length === 0) return
    const event = hashMismatchNotification({
      at: (alertDeps.now ?? Date.now)(),
      namespace: input.namespace,
      repo: input.repo,
      uploadId: input.uploadId,
      claim: input.claim,
      digest: input.digest,
      admins,
    })
    await alertDeps.notify(event)
  } catch {
    /* notify must not block the refuse path */
  }
}
