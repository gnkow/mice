import { EMPTY_AUDIT_CHANGE } from '../../audit/change.js'
import { actorFromUser } from '../../audit/index.js'
import { appendAudit } from '../../audit/index.js'
import type { AuditVia } from '../../audit/index.js'
import type { SessionUser } from '../../authentication/principal.js'
import type { ReasonRejection } from '../../audit/index.js'
import type { MutationSignatureRejection } from '../../merge/index.js'

export async function rejectUnclassifiedWrite(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  reason: string,
  scope: { namespace?: string; repo?: string } = {},
): Promise<Response> {
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 400,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: { reason },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'bad_request',
      error: { detail: 'Request body could not be classified' },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
}

/** URL import stays disabled until allowlist / redirect / caps / provenance exist (06 Q8–Q11). */
export const URL_IMPORT_DISABLED =
  'URL import is disabled until allowlist, redirect re-validation, caps and provenance controls exist'

export async function rejectUrlImportDisabled(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  scope: { namespace?: string; repo?: string } = {},
): Promise<Response> {
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 403,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: { reason: 'url_import_disabled' },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'forbidden',
      error: { detail: URL_IMPORT_DISABLED, code: 'url_import_disabled' },
    }),
    { status: 403, headers: { 'content-type': 'application/json' } },
  )
}

/** Stored-bytes quota refused this upload create (#183). */
export function storageQuotaExceededBody(input: {
  limitBytes: number
  usedBytes: number
  requestedBytes: number
  scope: 'namespace' | 'repository'
}): string {
  return JSON.stringify({
    status: 'error',
    status_message: 'insufficient_storage',
    error: {
      detail: `Upload would exceed ${input.scope} storage quota`,
      code: 'storage_quota_exceeded',
      scope: input.scope,
      limit_bytes: input.limitBytes,
      used_bytes: input.usedBytes,
      requested_bytes: input.requestedBytes,
    },
  })
}

/** Oxen volume free space cannot fit the declared create size (#184). */
export function filesystemQuotaExceededBody(input: {
  availableBytes: number
  requestedBytes: number
}): string {
  return JSON.stringify({
    status: 'error',
    status_message: 'insufficient_storage',
    error: {
      detail: 'Upload would exceed free space on the oxen data volume',
      code: 'filesystem_quota_exceeded',
      available_bytes: input.availableBytes,
      requested_bytes: input.requestedBytes,
    },
  })
}

/** Content hash is not reachable from the repository in the URL (#185 / Q22). */
export function hashNotInRepositoryBody(input: { hash: string }): string {
  return JSON.stringify({
    status: 'error',
    status_message: 'forbidden',
    error: {
      detail: 'Content hash is not reachable from this repository',
      code: 'hash_not_in_repository',
      hash: input.hash,
    },
  })
}

/** Declared create size over NS/REPO max upload bytes (#183). */
export function uploadTooLargeBody(input: {
  limitBytes: number
  requestedBytes: number
  scope: 'namespace' | 'repository'
}): string {
  return JSON.stringify({
    status: 'error',
    status_message: 'payload_too_large',
    error: {
      detail: `Upload exceeds ${input.scope} max upload size`,
      code: 'upload_too_large',
      scope: input.scope,
      limit_bytes: input.limitBytes,
      requested_bytes: input.requestedBytes,
    },
  })
}

/** Too many open reserved uploads (#183). */
export function concurrentUploadsExceededBody(input: {
  limit: number
  current: number
  scope: 'namespace' | 'repository'
}): string {
  return JSON.stringify({
    status: 'error',
    status_message: 'too_many_requests',
    error: {
      detail: `Too many concurrent uploads for this ${input.scope}`,
      code: 'concurrent_uploads_exceeded',
      scope: input.scope,
      limit: input.limit,
      current: input.current,
    },
  })
}

/** Transfer body exceeded the chunk / zip-import cap (#166). */
export async function rejectBodyTooLarge(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  maxBytes: number,
  scope: { namespace?: string; repo?: string } = {},
): Promise<Response> {
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 413,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: { reason: 'body_too_large', max_bytes: maxBytes },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'payload_too_large',
      error: {
        detail: `Request body exceeds the ${maxBytes}-byte limit for this transfer route`,
        code: 'body_too_large',
        max_bytes: maxBytes,
      },
    }),
    { status: 413, headers: { 'content-type': 'application/json' } },
  )
}

/** Zip unpack scan exceeded size/ratio/count/depth limits or special entries (#174, #175). */
export async function rejectZipUnpackLimits(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  decision: {
    code: string
    detail: string
    limit: number
    actual: number
    stats: {
      entries: number
      maxDepth: number
      compressedBytes: number
      uncompressedBytes: number
    }
    entry?: string
    entryClass?: string
  },
  scope: { namespace?: string; repo?: string } = {},
): Promise<Response> {
  const special =
    decision.entryClass != null
      ? { entry: decision.entry, entry_class: decision.entryClass }
      : {}
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 422,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: {
      reason: decision.entryClass != null ? 'zip_special_entry' : 'zip_unpack_limits',
      code: decision.code,
      limit: decision.limit,
      actual: decision.actual,
      stats: decision.stats,
      ...special,
    },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'unprocessable',
      error: {
        detail: decision.detail,
        code: decision.code,
        limit: decision.limit,
        actual: decision.actual,
        ...special,
      },
    }),
    { status: 422, headers: { 'content-type': 'application/json' } },
  )
}

/** Mutating path that is not a known Oxen operation — refuse; do not write an operation audit. */
export async function rejectUnsupportedOperation(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  scope: { namespace?: string; repo?: string } = {},
): Promise<Response> {
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 400,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: { reason: 'unsupported_operation' },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'bad_request',
      error: { detail: 'Unsupported or unknown API operation' },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
}

export async function rejectReason(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  rejection: ReasonRejection,
  scope: { namespace?: string; repo?: string },
): Promise<Response> {
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 400,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: { reason: rejection.code },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: rejection.code,
      error: { detail: rejection.detail },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
}

export async function rejectSignature(
  user: SessionUser,
  via: AuditVia,
  method: string,
  pathname: string,
  rejection: MutationSignatureRejection,
  scope: { namespace?: string; repo?: string },
): Promise<Response> {
  await appendAudit({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status: 400,
    action: 'request.rejected',
    change: EMPTY_AUDIT_CHANGE,
    ...(scope.namespace ? { namespace: scope.namespace } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
    detail: { reason: rejection.code },
  })
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: rejection.code,
      error: { detail: rejection.detail },
      code: rejection.code,
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
}

export function auditChainBroken(): Response {
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'audit_chain_broken',
      error: { detail: 'Audit chain verification failed; dataset changes are blocked until an instance admin acknowledges it' },
    }),
    { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '300' } },
  )
}

/** Before-state could not be read: refuse rather than audit a guessed change (fail closed). */
export function changeUnavailableResponse(): Response {
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'unavailable',
      error: { detail: 'Audit change could not be captured', code: 'audit_change_unavailable' },
    }),
    { status: 503, headers: { 'content-type': 'application/json' } },
  )
}

/** The mutation left the state as it was. */
export function noChangeResponse(): Response {
  return new Response(
    JSON.stringify({
      status: 'error',
      status_message: 'bad_request',
      error: { detail: 'No change', code: 'no_change' },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )
}
