import type { Context } from 'hono'
import { currentClock, env } from '../../shared/index.js'
import { EMPTY_AUDIT_CHANGE, NoChangeError, requireAuditChange } from '../../audit/change.js'
import type { AuditChange } from '../../audit/change.js'
import { proxyMutationChange, workspaceFilePathsFromPathname, workspaceIdFromAnswer } from './proxyChange.js'
import { interpretRequest } from '../../authentication/session.js'
import type { SessionUser } from '../../authentication/principal.js'
import { actorFromUser } from '../../audit/index.js'
import {
  alertUploadHashMismatch,
  appendAudit,
  appendIntent,
  appendOutcome,
  appendOutcomeWithTransferLineage,
  abandonUploadQuotaForDisplay,
  assertOxenVolumeCapacity,
  cancelOpenUpload,
  commitUploadQuota,
  buildChunkedUploadManifest,
  deriveCommitTransferManifest,
  hashMismatchOutcomeDetail,
  parseClientAssertedFileMeta,
  parseClientSha256Claim,
  parseDeclaredUploadSize,
  planTransferAudit,
  releaseUploadQuota,
  rememberUploadIntent,
  reserveUploadQuota,
  transferManifestOutcomeDetail,
  uploadBlobReader,
  uploadIntentStore,
  verifyUploadSha256AtComplete,
} from '../../audit/index.js'
import type { TransferManifest } from '../../audit/index.js'
import { deleteOxenIncompleteVersion } from './oxenIncompleteVersion.js'
import { auditChainBlocked } from '../../audit/index.js'
import type { AuditEvent, AuditVia } from '../../audit/index.js'
import { auditUnavailableResponse } from '../../audit/index.js'
import { AuditDetailPolicyError } from '../../audit/index.js'
import { isDatasetMutation } from '../../audit/index.js'
import { intentReasonFields } from '../../audit/index.js'
import { mutationSignatureAuditDetail } from '../../authentication/signing.js'
import { createDatasetCapture, createLineageCapture, type DatasetVersions } from './proxyLineage.js'
import { authorizeApiRequest } from '../../authz/index.js'
import { interpretRequestBody } from './proxyBody.js'
import { BodyTooLargeError } from './transferBodyLimits.js'
import { nonCanonicalPathReason } from '../../shared/index.js'
import {
  ensureBranchCreateSourceTip,
  filterNamespaceCatalog,
  finalizeProxiedRepoCreate,
  markStaleAfterProxiedTipWrite,
  recordAclBypassRead,
  resolveProxiedBranchTip,
  stampRepositoryIdOnRepoDetail,
} from './proxyEffects.js'
import { pinExportDownloadPath, resolveExportPin } from './exportPin.js'
import {
  EXPORT_MANIFEST_HEADER,
  digestExportManifest,
  encodeExportManifestHeader,
  exportRootFromPinnedPath,
  listOxenExportDir,
  resolveExportManifest,
  type ExportManifest,
} from './exportManifest.js'
import {
  EXPORT_ARTIFACT_CONTENT_TYPE,
  EXPORT_ARTIFACT_HEADER,
} from './exportArtifact.js'
import { planPreparedExportRange } from './exportRange.js'
import {
  findReadyPreparedExport,
  getPreparedExportById,
  openPreparedExportStream,
  preparedExportStoreKey,
} from './exportPreparedStore.js'
import {
  preparedExportPublicStatus,
  startExportPrepare,
} from './exportPrepare.js'
import { Readable } from 'node:stream'
import {
  mapDisplayRequestToPhysical,
  mapPhysicalResponseToDisplay,
  parseCommitIdFromJson,
  resolvePhysicalRepo,
  type PhysicalRepoRef,
} from '../../namespaces/index.js'
import { renameRepository } from '../../authz/index.js'
import { decideSelfMerge, selfMergeAuditDetail } from '../../merge/index.js'
import { decideProxiedValidatedBranchWrite } from '../../merge/index.js'
import { filterRequestHeaders, HOP_BY_HOP } from './proxyHeaders.js'
import {
  auditChainBroken,
  changeUnavailableResponse,
  noChangeResponse,
  rejectBodyTooLarge,
  rejectZipUnpackLimits,
  rejectUnclassifiedWrite,
  rejectUnsupportedOperation,
  rejectUrlImportDisabled,
  concurrentUploadsExceededBody,
  filesystemQuotaExceededBody,
  hashNotInRepositoryBody,
  storageQuotaExceededBody,
  uploadTooLargeBody,
} from './proxyReject.js'
import {
  assertHashesReachableInRepo,
  assertVersionQueryHashesReachable,
  contentHashFromVersionsDownloadPath,
  probeOxenVersionHashReachable,
} from './versionHashReachability.js'
import { resolveMutationControls } from './proxyMutationControls.js'
import { getUpstreamFetch, loadMergeAuthors, setUpstreamFetch } from './proxyUpstream.js'
import { readOxenVersionBlob } from './oxenVersionBlob.js'

export { setUpstreamFetch }


export type ProxyAuth = {
  user: SessionUser
  via: AuditVia
}

export async function proxyToOxen(
  c: Context,
  auth: ProxyAuth,
): Promise<Response> {
  const { user, via } = auth
  const url = new URL(c.req.url)
  const pathname = url.pathname
  const method = c.req.method
  const nonCanonical = nonCanonicalPathReason(pathname)
  if (nonCanonical) {
    return new Response(
      JSON.stringify({
        status: 'error',
        status_message: 'bad_request',
        error: { detail: `Non-canonical request path (${nonCanonical})` },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
  }

  const mutatingEarly = method !== 'GET' && method !== 'HEAD'
  const classifiedEarly = interpretRequest(method, pathname)
  // Unknown mutating routes are refused — never audited as a catch-all "other" operation.
  if (mutatingEarly && !classifiedEarly.recognized) {
    return rejectUnsupportedOperation(user, via, method, pathname, {
      namespace: classifiedEarly.namespace,
      repo: classifiedEarly.repo,
    })
  }
  // URL import stays disabled for every role until SSRF controls exist (06 / #161).
  if (mutatingEarly && classifiedEarly.action === 'import.url') {
    return rejectUrlImportDisabled(user, via, method, pathname, {
      namespace: classifiedEarly.namespace,
      repo: classifiedEarly.repo,
    })
  }

  const reqHeaders = filterRequestHeaders(c.req.raw.headers)

  const {
    body,
    signatureBody,
    message,
    createNs,
    createRepo,
    bodyWorkspaceId,
    moveNewPath,
    copyFrom,
    restoreFrom,
    rejection,
    bodyTooLargeMaxBytes,
    zipUnpackRejection,
    zipTransferManifest,
  } = await interpretRequestBody(c, user, method, pathname, url.searchParams, reqHeaders)

  const decision = await authorizeApiRequest({
    user,
    via,
    method,
    pathname,
    createNamespace: createNs,
    createRepo: createRepo,
  })
  if (!decision.allow) {
    return new Response(
      JSON.stringify({
        status: 'error',
        status_message: decision.status === 503 ? 'unavailable' : 'forbidden',
        error: { detail: decision.reason },
      }),
      {
        status: decision.status,
        headers: { 'content-type': 'application/json' },
      },
    )
  }

  if (rejection === 'body_too_large') {
    const classified = interpretRequest(method, pathname)
    return rejectBodyTooLarge(
      user,
      via,
      method,
      pathname,
      bodyTooLargeMaxBytes ?? 0,
      {
        namespace: classified.namespace ?? createNs,
        repo: classified.repo ?? createRepo,
      },
    )
  }

  if (rejection === 'zip_unpack_limits' && zipUnpackRejection) {
    const classified = interpretRequest(method, pathname)
    return rejectZipUnpackLimits(
      user,
      via,
      method,
      pathname,
      zipUnpackRejection,
      {
        namespace: classified.namespace ?? createNs,
        repo: classified.repo ?? createRepo,
      },
    )
  }

  if (rejection) {
    const classified = interpretRequest(method, pathname)
    return rejectUnclassifiedWrite(user, via, method, pathname, rejection, {
      namespace: classified.namespace ?? createNs,
      repo: classified.repo ?? createRepo,
    })
  }

  const mutating = method !== 'GET' && method !== 'HEAD'
  const classified = interpretRequest(method, pathname)
  // List/detail namespace routes put the display name on `targetNamespace`, not `namespace`.
  const ns = classified.namespace ?? classified.targetNamespace ?? createNs
  const repo = classified.repo ?? createRepo

  if (mutating && isDatasetMutation(classified.action) && auditChainBlocked()) return auditChainBroken()

  const controlsResult = await resolveMutationControls({
    c,
    user,
    via,
    method,
    pathname,
    action: classified.action,
    message,
    signatureBody,
    ns,
    repo,
    mutating,
  })
  if (!controlsResult.ok) return controlsResult.response
  const { reason, changeControlId, signatureId, signatureRecord } = controlsResult.controls

  if (decision.aclBypass) {
    await recordAclBypassRead({
      user,
      via,
      method,
      pathname,
      namespace: createNs,
      repo: createRepo,
      reason: decision.reason,
    })
  }


  const lineage = createLineageCapture({
    method,
    pathname,
    moveNewPath,
    copyFrom,
    restoreFrom,
    user,
    via,
    fetchImpl: (input, init) => getUpstreamFetch()(input, init),
  })

  const datasetVersions = createDatasetCapture({
    method,
    pathname,
    action: classified.action,
    fetchImpl: (input, init) => getUpstreamFetch()(input, init),
  })

  const auditFields = (status: number, versions: DatasetVersions = {}) => ({
    actor: actorFromUser(user),
    via,
    method,
    path: pathname,
    status,
    action: classified.action,
    namespace: ns,
    repo,
    message,
    ...intentReasonFields({ reason, changeControlId, signatureId }),
    ...versions,
    detail: {
      ...(bodyWorkspaceId ? { workspace_id: bodyWorkspaceId } : {}),
      ...classified.detail,
      ...(moveNewPath ? { new_path: moveNewPath } : {}),
      ...(copyFrom ? { copy_from: copyFrom } : {}),
      ...(restoreFrom ? { restore_from: restoreFrom } : {}),
      ...(lineage.kind() ? { lineage_kind: lineage.kind() } : {}),
      ...(signatureId && signatureRecord
        ? mutationSignatureAuditDetail(signatureId, signatureRecord)
        : {}),
    },
  })

  // Chunked upload (#167): Intent at create, skip chunks, Outcome at complete.
  // #168: optional client SHA-256 claim at create; verify at complete.
  const transferPlan = mutating
    ? await planTransferAudit({
        transferPhase: classified.transferPhase,
        uploadId:
          typeof classified.detail?.upload_id === 'string'
            ? classified.detail.upload_id
            : undefined,
        namespace: ns,
        repo,
      })
    : { mode: 'normal' as const }

  let createSha256Claim: string | undefined
  let createDeclaredBytes: number | undefined
  let createClientAsserted = parseClientAssertedFileMeta(signatureBody)
  if (mutating && transferPlan.mode === 'open_intent') {
    const parsedClaim = parseClientSha256Claim(signatureBody)
    if (!parsedClaim.ok) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: parsedClaim.error, code: 'sha256_claim_invalid' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    if (parsedClaim.claim) createSha256Claim = parsedClaim.claim
    const parsedSize = parseDeclaredUploadSize(signatureBody)
    if (!parsedSize.ok) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: parsedSize.error, code: 'upload_size_invalid' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    createDeclaredBytes = parsedSize.bytes
  }

  // Fail closed: nothing reaches oxen unless the intent is on the chain
  // (except chunk PUTs, which ride under the create Intent).
  let intent: AuditEvent | undefined
  /** Create Intent kept open until complete — do not Outcome on success. */
  let openIntentKey: string | undefined
  /** Complete links Outcome to this create Intent id (no new Intent). */
  let linkedIntentId: string | undefined
  /** SHA-256 claim remembered at create (#168). */
  let linkedSha256Claim: string | undefined
  /** Client-asserted name/mtime from create (#176). */
  let linkedClientAsserted: { name?: string; mtime?: string } = {}
  const skipTransferAudit =
    transferPlan.mode === 'skip' || transferPlan.mode === 'user_cancel'

  // Export prepare/download is not an Intent↔Outcome mutation (#182).
  const skipExportMutationAudit = classified.action === 'export'
  // Clone complete writes its own Intent↔Outcome after deriving the manifest (#187).
  const skipCloneCompleteAudit = classified.action === 'transfer.clone'

  if (mutating && !skipTransferAudit && !skipExportMutationAudit && !skipCloneCompleteAudit) {
    try {
      if (transferPlan.mode === 'link_outcome') {
        linkedIntentId = transferPlan.intentId
        linkedSha256Claim = transferPlan.sha256Claim
        linkedClientAsserted = {
          ...(transferPlan.clientAssertedName
            ? { name: transferPlan.clientAssertedName }
            : {}),
          ...(transferPlan.clientAssertedMtime
            ? { mtime: transferPlan.clientAssertedMtime }
            : {}),
        }
      } else {
        const baseFields = auditFields(0)
        intent = await appendIntent({
          ...baseFields,
          detail: {
            ...baseFields.detail,
            ...(createSha256Claim ? { sha256_claim: createSha256Claim } : {}),
          },
        })
        // Remember only after oxen create succeeds — failed creates get an Outcome
        // here and must not linger for abandon TTL (#171).
        if (transferPlan.mode === 'open_intent') {
          openIntentKey = transferPlan.key
        }
      }
    } catch (err) {
      if (err instanceof AuditDetailPolicyError) {
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'bad_request',
            error: { detail: err.message, code: err.code },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      return auditUnavailableResponse()
    }
  }

  const outcomeIntentId = () => linkedIntentId ?? intent?.id
  async function writeOutcome(
    partial: Parameters<typeof appendOutcome>[1],
  ): Promise<AuditEvent | null> {
    const id = outcomeIntentId()
    if (!id) return null
    return appendOutcome(id, partial)
  }

  // Validated branches: no direct tip-changing writes (signed MR only).
  if (mutating) {
    const validated = await decideProxiedValidatedBranchWrite({
      action: classified.action,
      pathname,
      detailBranch:
        typeof classified.detail?.branch === 'string' ? classified.detail.branch : undefined,
      body: signatureBody,
      namespace: ns,
      repo,
      fetchImpl: (input, init) => getUpstreamFetch()(input, init),
    })
    if (!validated.allow) {
      if (outcomeIntentId()) {
        const fields = auditFields(403)
        await writeOutcome( {
          ...fields,
          detail: {
            ...fields.detail,
            validated_branch: true,
            branch: validated.branch,
            reason: validated.reason,
            default_branch: validated.defaultBranch,
          },
        })
      }
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'forbidden',
          error: { detail: validated.reason, code: 'validated_branch' },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )
    }
  }

  // Repositories: 4-eyes self-merge check (authz already enforced the role floor above).
  let mergeAuthors: string[] | undefined
  if (mutating && classified.action === 'merge') {
    const loaded = await loadMergeAuthors(pathname, reqHeaders)
    if (!loaded.ok) {
      if (outcomeIntentId()) {
        const fields = auditFields(503)
        await writeOutcome( {
          ...fields,
          detail: { ...fields.detail, self_merge: true, reason: 'authors_unavailable' },
        })
      }
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'unavailable',
          error: { detail: 'Merge author check unavailable' },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      )
    }
    const selfMerge = decideSelfMerge(user, loaded.authors)
    if (!selfMerge.allow) {
      if (outcomeIntentId()) {
        const fields = auditFields(403)
        await writeOutcome( {
          ...fields,
          detail: {
            ...fields.detail,
            ...selfMergeAuditDetail(user, loaded.authors, selfMerge),
          },
        })
      }
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'forbidden',
          error: { detail: selfMerge.reason },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )
    }
    mergeAuthors = loaded.authors
  }

  // Physical UUID keys must never move — AuthZ transfer is a namespace re-point only.
  if (
    mutating &&
    ns &&
    repo &&
    (method === 'PATCH' || method === 'PUT') &&
    /\/transfer\/?$/.test(pathname.replace(/\/+$/, '') || '/')
  ) {
    await writeOutcome( auditFields(400))
    return new Response(
      JSON.stringify({
        status: 'error',
        status_message: 'bad_request',
        error: {
          code: 'oxen_transfer_refused',
          detail:
            'Physical repository transfer is disabled; use AuthZ POST /auth/namespaces/:ns/repos/:repo/transfer',
        },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
  }

  // Display-name rename only: oxen physical keys are stable UUIDs (no in-place oxen rename).
  if (
    mutating &&
    ns &&
    repo &&
    method === 'PATCH' &&
    /\/rename\/?$/.test(pathname.replace(/\/+$/, '') || '/')
  ) {
    let nextName = ''
    // Prefer signatureBody (pre–author-injection). Injected `name` must never become the new repo name.
    const fromSignature =
      signatureBody && typeof signatureBody === 'object' && !Array.isArray(signatureBody)
        ? (signatureBody as Record<string, unknown>)
        : null
    if (fromSignature) {
      nextName = String(fromSignature.repo_name ?? fromSignature.name ?? '').trim()
    }
    if (!nextName) {
      try {
        const parsed =
          typeof body === 'string' ? (JSON.parse(body) as Record<string, unknown>) : {}
        nextName = String(parsed.repo_name ?? '').trim()
      } catch {
        nextName = ''
      }
    }
    if (!nextName) {
      await writeOutcome( auditFields(400))
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: 'Repository name required' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    if (nextName === repo) {
      await writeOutcome( { ...auditFields(400), change: EMPTY_AUDIT_CHANGE })
      return noChangeResponse()
    }
    const result = await renameRepository(ns, repo, nextName)
    if (!result.ok) {
      await writeOutcome( auditFields(400))
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: result.error },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    const payload = JSON.stringify({
      status: 'success',
      status_message: 'resource_updated',
      repository: { namespace: ns, name: nextName },
    })
    if (outcomeIntentId()) {
      await writeOutcome( {
        ...auditFields(200),
        action: 'repo.rename',
        change: requireAuditChange({ name: repo }, { name: nextName }),
        repo: nextName,
        detail: { previous_name: repo, name: nextName },
      })
    }
    return new Response(payload, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  // Display names stay on the client/AuthZ path; oxen sees stable UUID keys.
  const mapped = await mapDisplayRequestToPhysical({
    pathname,
    body: typeof body === 'string' ? body : undefined,
    signatureBody,
    user,
    ns,
    repo,
    kind: classified.kind,
    action: classified.action,
  })
  if (!mapped.ok) {
    return new Response(
      JSON.stringify({
        status: 'error',
        status_message: 'forbidden',
        error: { detail: 'Cannot create repository: AuthZ namespace is missing or create is blocked' },
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )
  }
  let upstreamPath = mapped.path
  let upstreamBody: typeof body = mapped.body !== undefined ? mapped.body : body
  const createdPhysical: PhysicalRepoRef | null = mapped.createdPhysical
  const initialCommitMessage = mapped.initialCommitMessage
  const createBranches = mapped.createBranches
  /** Physical ids of the repo the request targets (before-state of a delete). */
  const physicalRepo = mapped.physicalRepo
  /** Frozen commit Pin for archive export (#178) — set when action is export. */
  let exportPin: string | undefined
  let exportPinFromBranch: string | undefined
  /** Completeness manifest (#179) — Pin, counts, omitted/denied paths. */
  let exportManifest: ExportManifest | undefined
  /** Byte estimate from oxen dir listing when Content-Length is absent (#180). */
  let exportBytesEstimate = 0
  /** Create reserved against namespace stored-bytes quota (#183). */
  let quotaReserved = false
  const quotaUploadId =
    typeof classified.detail?.upload_id === 'string'
      ? classified.detail.upload_id
      : undefined

  // #189: user Cancel closes open create Intent + cleans chunks (not Stop/Resume).
  if (transferPlan.mode === 'user_cancel' && ns && repo && quotaUploadId) {
    const canceled = await cancelOpenUpload({
      namespace: ns,
      repo,
      uploadId: quotaUploadId,
      actor: actorFromUser(user),
      via,
      method,
      path: pathname,
      deps: {
        store: uploadIntentStore(),
        now: () => currentClock.now(),
        appendOutcome,
        cleanupChunks: async (ref) => {
          const physical = await resolvePhysicalRepo(ref.namespace, ref.repo)
          if (!physical) return deleteOxenIncompleteVersion(ref)
          return deleteOxenIncompleteVersion({
            namespace: physical.namespaceId,
            repo: physical.repositoryId,
            uploadId: ref.uploadId,
          })
        },
        releaseQuota: async (ref) => {
          await abandonUploadQuotaForDisplay(ref)
        },
      },
    })
    if (!canceled.ok) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'not_found',
          error: {
            detail: 'No open upload to cancel',
            code: 'upload_cancel_not_found',
          },
        }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({
        status: 'ok',
        status_message: 'resource_deleted',
        upload_id: quotaUploadId,
        chunks: canceled.chunks,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  // #187 / Q25: BFF-only clone complete — derive commit-level transfer manifest + Outcome.
  if (classified.action === 'transfer.clone' && ns && repo) {
    const bodyObj =
      signatureBody && typeof signatureBody === 'object' && !Array.isArray(signatureBody)
        ? (signatureBody as Record<string, unknown>)
        : null
    const commitRaw = bodyObj?.commit_id ?? bodyObj?.commitId ?? bodyObj?.commit
    const commitId = typeof commitRaw === 'string' ? commitRaw.trim() : ''
    if (!commitId) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: 'commit_id required', code: 'clone_commit_required' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    let cloneManifest: TransferManifest
    try {
      cloneManifest = await deriveCommitTransferManifest({
        kind: 'cli_clone',
        namespace: physicalRepo?.namespaceId ?? ns,
        repo: physicalRepo?.repositoryId ?? repo,
        commitId,
      })
    } catch (err) {
      console.error('[mice-auth] clone transfer manifest failed', err)
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'unavailable',
          error: {
            detail: 'Could not derive commit transfer manifest for clone',
            code: 'transfer_manifest_unavailable',
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      )
    }
    try {
      const intent = await appendIntent({
        ...auditFields(0),
        action: 'transfer.clone',
        detail: { commit_id: commitId },
      })
      const linked = await appendOutcomeWithTransferLineage(
        intent.id,
        {
          ...auditFields(200),
          change: EMPTY_AUDIT_CHANGE,
          detail: {
            commit_id: commitId,
            ...transferManifestOutcomeDetail(cloneManifest),
          },
        },
        {
          namespace: ns,
          repo,
          actor: actorFromUser(user),
          via,
          commitId,
          manifest: cloneManifest,
        },
      )
      if (!linked) {
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'unavailable',
            error: {
              detail: 'Clone transfer lineage / Outcome projection failed',
              code: 'transfer_lineage_failed',
            },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        )
      }
    } catch (err) {
      if (err instanceof AuditDetailPolicyError) {
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'bad_request',
            error: { detail: err.message, code: err.code },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      return auditUnavailableResponse()
    }
    return new Response(
      JSON.stringify({
        status: 'ok',
        status_message: 'resource_created',
        commit_id: commitId,
        file_count: cloneManifest.files.length,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  // #185 / Q22: content-hash download only when each hash is reachable from this repo.
  // Covers QUERY /versions (batch) and GET/HEAD /versions/{hash} (single).
  if (physicalRepo) {
    let reachability:
      | Awaited<ReturnType<typeof assertVersionQueryHashesReachable>>
      | undefined
    if (
      classified.action === 'versions.query' &&
      (upstreamBody instanceof ArrayBuffer || upstreamBody instanceof Uint8Array)
    ) {
      reachability = await assertVersionQueryHashesReachable({
        namespace: physicalRepo.namespaceId,
        repo: physicalRepo.repositoryId,
        gzipBody: upstreamBody,
      })
    } else if (
      (method === 'GET' || method === 'HEAD') &&
      classified.action === 'repo.read'
    ) {
      const hash = contentHashFromVersionsDownloadPath(pathname)
      if (hash) {
        reachability = await assertHashesReachableInRepo({
          namespace: physicalRepo.namespaceId,
          repo: physicalRepo.repositoryId,
          hashes: [hash],
          probe: probeOxenVersionHashReachable,
        })
      }
    }
    if (reachability && !reachability.ok) {
      if (reachability.code === 'hash_not_in_repository') {
        const fields = auditFields(403)
        await writeOutcome({
          ...fields,
          change: EMPTY_AUDIT_CHANGE,
          detail: {
            ...fields.detail,
            reason: 'hash_not_in_repository',
            hash: reachability.hash,
          },
        })
        return new Response(hashNotInRepositoryBody({ hash: reachability.hash }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: reachability.error, code: 'hash_list_invalid' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
  }

  // #184 / Q13: live free-space backstop on oxen volume (no boot-time reserved size).
  if (
    mutating &&
    transferPlan.mode === 'open_intent' &&
    createDeclaredBytes !== undefined &&
    physicalRepo &&
    quotaUploadId
  ) {
    const fsCapacity = await assertOxenVolumeCapacity(createDeclaredBytes)
    if (!fsCapacity.ok) {
      openIntentKey = undefined
      if (fsCapacity.code === 'filesystem_quota_exceeded') {
        const fields = auditFields(507)
        await writeOutcome({
          ...fields,
          change: EMPTY_AUDIT_CHANGE,
          detail: {
            ...fields.detail,
            reason: 'filesystem_quota_exceeded',
            available_bytes: fsCapacity.availableBytes,
            requested_bytes: fsCapacity.requestedBytes,
          },
        })
        return new Response(
          filesystemQuotaExceededBody({
            availableBytes: fsCapacity.availableBytes,
            requestedBytes: fsCapacity.requestedBytes,
          }),
          { status: 507, headers: { 'content-type': 'application/json' } },
        )
      }
      const fields = auditFields(503)
      await writeOutcome({
        ...fields,
        change: EMPTY_AUDIT_CHANGE,
        detail: {
          ...fields.detail,
          reason: 'filesystem_unavailable',
          error: fsCapacity.detail,
        },
      })
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'unavailable',
          error: {
            detail: 'Cannot read free space on the oxen data volume',
            code: 'filesystem_unavailable',
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      )
    }
  }

  // #183 / Q13: reserve stored-bytes quota after physical map (FOR UPDATE admits).
  if (
    mutating &&
    transferPlan.mode === 'open_intent' &&
    createDeclaredBytes !== undefined &&
    physicalRepo &&
    quotaUploadId
  ) {
    const reserved = await reserveUploadQuota({
      namespaceId: physicalRepo.namespaceId,
      repositoryId: physicalRepo.repositoryId,
      uploadId: quotaUploadId,
      reservedBytes: createDeclaredBytes,
      intentId: intent?.id,
    })
    if (!reserved.ok) {
      openIntentKey = undefined
      if (reserved.code === 'upload_too_large') {
        const fields = auditFields(413)
        await writeOutcome({
          ...fields,
          change: EMPTY_AUDIT_CHANGE,
          detail: {
            ...fields.detail,
            reason: 'upload_too_large',
            scope: reserved.scope,
            limit_bytes: reserved.limitBytes,
            requested_bytes: reserved.requestedBytes,
          },
        })
        return new Response(
          uploadTooLargeBody({
            limitBytes: reserved.limitBytes,
            requestedBytes: reserved.requestedBytes,
            scope: reserved.scope,
          }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        )
      }
      if (reserved.code === 'concurrent_uploads_exceeded') {
        const fields = auditFields(429)
        await writeOutcome({
          ...fields,
          change: EMPTY_AUDIT_CHANGE,
          detail: {
            ...fields.detail,
            reason: 'concurrent_uploads_exceeded',
            scope: reserved.scope,
            limit: reserved.limit,
            current: reserved.current,
          },
        })
        return new Response(
          concurrentUploadsExceededBody({
            limit: reserved.limit,
            current: reserved.current,
            scope: reserved.scope,
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      if (reserved.code === 'storage_quota_exceeded') {
        const fields = auditFields(507)
        await writeOutcome({
          ...fields,
          change: EMPTY_AUDIT_CHANGE,
          detail: {
            ...fields.detail,
            reason: 'storage_quota_exceeded',
            scope: reserved.scope,
            limit_bytes: reserved.limitBytes,
            used_bytes: reserved.usedBytes,
            requested_bytes: reserved.requestedBytes,
          },
        })
        return new Response(
          storageQuotaExceededBody({
            limitBytes: reserved.limitBytes,
            usedBytes: reserved.usedBytes,
            requestedBytes: reserved.requestedBytes,
            scope: reserved.scope,
          }),
          { status: 507, headers: { 'content-type': 'application/json' } },
        )
      }
      const fields = auditFields(503)
      await writeOutcome({
        ...fields,
        change: EMPTY_AUDIT_CHANGE,
        detail: { ...fields.detail, reason: 'quota_namespace_missing' },
      })
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'unavailable',
          error: { detail: 'Cannot reserve upload quota', code: 'quota_unavailable' },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      )
    }
    quotaReserved = true
  }

  /** Commit or release a reservation when the transfer ends (#183). */
  async function settleUploadQuota(kind: 'commit' | 'release'): Promise<void> {
    if (!physicalRepo || !quotaUploadId) return
    try {
      if (kind === 'commit') {
        await commitUploadQuota({
          repositoryId: physicalRepo.repositoryId,
          uploadId: quotaUploadId,
        })
      } else {
        await releaseUploadQuota({
          repositoryId: physicalRepo.repositoryId,
          uploadId: quotaUploadId,
        })
      }
    } catch {
      /* best-effort; expiry sweep is the safety net */
    }
  }

  // Prepared export (#181/#182): prepare → disk → ranged download (no in-memory buffer).
  if (classified.action === 'export' && ns && repo) {
    const listNs = physicalRepo?.namespaceId ?? ns
    const listRepo = physicalRepo?.repositoryId ?? repo

    if (typeof classified.detail?.prepareId === 'string') {
      const rec = getPreparedExportById(classified.detail.prepareId)
      if (!rec) {
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'not_found',
            error: { detail: 'Prepared export not found', code: 'export_prepare_missing' },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ status: 'ok', prepare: preparedExportPublicStatus(rec) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const revision =
      typeof classified.detail?.branch === 'string'
        ? classified.detail.branch
        : undefined

    if (classified.detail?.prepare === true) {
      const template = upstreamPath.includes('/export/prepare/')
        ? upstreamPath.replace('/export/prepare/', '/export/download/')
        : upstreamPath
      const started = await startExportPrepare({
        user,
        via,
        namespace: ns,
        repo,
        listNamespace: listNs,
        listRepo,
        upstreamPathTemplate: template,
        revision,
        auditBase: (status) => auditFields(status),
      })
      if (!started.ok) {
        return new Response(JSON.stringify(started.body), {
          status: started.status,
          headers: { 'content-type': 'application/json', ...(started.headers ?? {}) },
        })
      }
      return new Response(
        JSON.stringify({
          status: 'ok',
          prepare: preparedExportPublicStatus(started.record),
          manifest: started.manifest,
        }),
        {
          status: started.record.status === 'ready' ? 200 : 202,
          headers: {
            'content-type': 'application/json',
            [EXPORT_MANIFEST_HEADER]: encodeExportManifestHeader(started.manifest),
            'x-mice-export-pin': started.manifest.pin,
          },
        },
      )
    }

    // Download: resolve pin + manifest, serve from disk or require prepare.
    const resolved = await resolveExportPin({
      revision,
      resolveBranchTip: (branch) => resolveProxiedBranchTip(ns, repo, branch),
    })
    if (!resolved.ok) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: resolved.error, code: 'export_pin_unresolved' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    const pinned = pinExportDownloadPath(upstreamPath, resolved.pin)
    if (!pinned) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: 'Export path could not be pinned', code: 'export_pin_path' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    upstreamPath = pinned
    exportPin = resolved.pin
    exportPinFromBranch = resolved.fromBranch
    const exportRoot = exportRootFromPinnedPath(upstreamPath)
    try {
      const resolvedManifest = await resolveExportManifest({
        namespace: listNs,
        repo: listRepo,
        pin: resolved.pin,
        root: exportRoot,
        listDir: (path) =>
          listOxenExportDir({
            upstreamBase: env.oxenUpstream,
            namespace: listNs,
            repo: listRepo,
            pin: resolved.pin,
            path,
            fetchImpl: getUpstreamFetch(),
          }),
      })
      exportManifest = resolvedManifest.manifest
      exportBytesEstimate = resolvedManifest.bytesEstimate
    } catch {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'unavailable',
          error: {
            detail: 'Could not list export paths for the completeness manifest',
            code: 'export_manifest_unavailable',
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      )
    }
    if (exportManifest.omitted.length > 0) {
      const headers = new Headers({
        'content-type': 'application/json',
        [EXPORT_MANIFEST_HEADER]: encodeExportManifestHeader(exportManifest),
        'x-mice-export-pin': exportManifest.pin,
      })
      if (exportPinFromBranch) headers.set('x-mice-export-from-branch', exportPinFromBranch)
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'conflict',
          error: {
            detail:
              'Export omitted paths the caller cannot read; filtered archive requires a prepared artifact',
            code: 'export_omitted_paths',
            manifest: exportManifest,
          },
        }),
        { status: 409, headers },
      )
    }

    const storeKey = preparedExportStoreKey({
      namespace: ns,
      repo,
      pin: exportManifest.pin,
      root: exportRoot,
      manifestDigest: digestExportManifest(exportManifest),
    })
    let ready = findReadyPreparedExport(storeKey)
    if (!ready) {
      const started = await startExportPrepare({
        user,
        via,
        namespace: ns,
        repo,
        listNamespace: listNs,
        listRepo,
        upstreamPathTemplate: upstreamPath,
        revision: exportManifest.pin,
        auditBase: (status) => auditFields(status),
      })
      if (!started.ok) {
        return new Response(JSON.stringify(started.body), {
          status: started.status,
          headers: { 'content-type': 'application/json' },
        })
      }
      ready = started.record.status === 'ready' ? started.record : null
      if (!ready) {
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'conflict',
            error: {
              detail: 'Prepared export is not ready; poll prepare status then retry download',
              code: 'export_prepare_required',
              prepare: preparedExportPublicStatus(started.record),
            },
            prepare: preparedExportPublicStatus(started.record),
          }),
          {
            status: 409,
            headers: {
              'content-type': 'application/json',
              [EXPORT_MANIFEST_HEADER]: encodeExportManifestHeader(exportManifest),
              'x-mice-export-pin': exportManifest.pin,
            },
          },
        )
      }
    }

    const total = ready.sizeBytes ?? 0
    const plan = planPreparedExportRange(total, c.req.header('range'))
    const resHeaders = new Headers({
      'content-type': EXPORT_ARTIFACT_CONTENT_TYPE,
      [EXPORT_ARTIFACT_HEADER]: '1',
      [EXPORT_MANIFEST_HEADER]: encodeExportManifestHeader(exportManifest),
      'x-mice-export-pin': exportManifest.pin,
      'accept-ranges': plan.headers['accept-ranges'],
      'content-length': plan.headers['content-length'],
    })
    if (plan.headers['content-range']) {
      resHeaders.set('content-range', plan.headers['content-range'])
    }
    if (exportPinFromBranch) {
      resHeaders.set('x-mice-export-from-branch', exportPinFromBranch)
    }
    if (plan.status === 416) {
      return new Response(null, { status: 416, headers: resHeaders })
    }
    const opened = openPreparedExportStream(ready.id, plan.start, plan.end)
    if (!opened) {
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'unavailable',
          error: { detail: 'Prepared export file missing', code: 'export_prepare_missing' },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(Readable.toWeb(opened.stream) as unknown as BodyInit, {
      status: plan.status,
      statusText: plan.status === 206 ? 'Partial Content' : 'OK',
      headers: resHeaders,
    })
  }

  /** AuthZ settings snapshot for proxied `repo.metadata` (fail-closed when the repo is missing). */
  let metadataBefore: Record<string, unknown> | undefined
  let metadataAfter: Record<string, unknown> | undefined
  if (classified.action === 'repo.metadata' && ns && repo) {
    const { readRepository } = await import('../../authz/stores.js')
    const row = await readRepository(ns, repo)
    if (!row) {
      await writeOutcome( { ...auditFields(400), change: EMPTY_AUDIT_CHANGE })
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'bad_request',
          error: { detail: 'Repository not found', code: 'audit_change_unavailable' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    metadataBefore = { name: row.name, description: row.description ?? '' }
    let nextDescription = row.description ?? ''
    const src =
      signatureBody && typeof signatureBody === 'object' && !Array.isArray(signatureBody)
        ? (signatureBody as Record<string, unknown>)
        : typeof body === 'string'
          ? (() => {
              try {
                return JSON.parse(body) as Record<string, unknown>
              } catch {
                return {}
              }
            })()
          : {}
    if (typeof src.description === 'string') nextDescription = src.description
    metadataAfter = { name: row.name, description: nextDescription }
  }

  // Empty-repo branch create: materialize missing `from_name` as an empty tip
  // (oxen cannot fork without a commit). No files are seeded.
  if (mutating && classified.action === 'branch.create' && ns && repo) {
    let fromName: string | undefined
    const fromSig =
      signatureBody && typeof signatureBody === 'object' && !Array.isArray(signatureBody)
        ? (signatureBody as Record<string, unknown>).from_name
        : undefined
    if (typeof fromSig === 'string') fromName = fromSig
    else if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as { from_name?: unknown }
        if (typeof parsed.from_name === 'string') fromName = parsed.from_name
      } catch {
        /* ignore */
      }
    }
    await ensureBranchCreateSourceTip(ns, repo, fromName, user)
  }

  // #169 / Q24: when a SHA-256 claim is present, verify before oxen complete so a
  // mismatch refuses without landing the version finalize (no commit path).
  let preVerifiedSha256: string | undefined
  const uploadIdForVerify =
    typeof classified.detail?.upload_id === 'string'
      ? classified.detail.upload_id
      : undefined
  const readBlobForVerify = async (input: {
    namespace: string
    repo: string
    uploadId: string
  }) => {
    const injected = await uploadBlobReader()(input)
    if (injected) return injected
    return readOxenVersionBlob({
      namespace: physicalRepo?.namespaceId ?? input.namespace,
      repo: physicalRepo?.repositoryId ?? input.repo,
      uploadId: input.uploadId,
    })
  }
  if (
    mutating &&
    transferPlan.mode === 'link_outcome' &&
    linkedSha256Claim &&
    ns &&
    repo &&
    uploadIdForVerify
  ) {
    const early = await verifyUploadSha256AtComplete({
      claim: linkedSha256Claim,
      namespace: ns,
      repo,
      uploadId: uploadIdForVerify,
      readBlob: readBlobForVerify,
    })
    if (early.status === 'mismatch') {
      const mismatchDetail = hashMismatchOutcomeDetail({
        digest: early.digest,
        claim: early.claim,
        uploadId: uploadIdForVerify,
      })
      const fields = auditFields(422)
      await writeOutcome({
        ...fields,
        change: EMPTY_AUDIT_CHANGE,
        detail: { ...fields.detail, ...mismatchDetail },
      })
      await alertUploadHashMismatch({
        namespace: ns,
        repo,
        uploadId: uploadIdForVerify,
        claim: early.claim,
        digest: early.digest,
      })
      await settleUploadQuota('release')
      return new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'hash_mismatch',
          error: {
            detail: 'SHA-256 claim does not match assembled upload',
            code: 'sha256_mismatch',
            sha256: early.digest,
            sha256_claim: early.claim,
          },
        }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      )
    }
    if (early.status === 'verified') preVerifiedSha256 = early.digest
    // unread → fall through; verify after oxen complete when the blob is readable
  }

  // Fail closed: when the before-state of a mutation cannot be read, nothing reaches oxen.
  let upstream: Response | undefined
  let changeUnavailable = false
  try {
    await lineage.before()
    if (mutating) await datasetVersions.before()
    changeUnavailable =
      mutating &&
      (datasetVersions.baseState() === 'unavailable' ||
        lineage.beforeUnavailable() ||
        (classified.action === 'repo.delete' && !physicalRepo))
    if (!changeUnavailable) {
      const streamBody =
        typeof ReadableStream !== 'undefined' &&
        upstreamBody instanceof ReadableStream
      upstream = await getUpstreamFetch()(
        `${env.oxenUpstream}${upstreamPath}${url.search}`,
        {
          method,
          headers: reqHeaders,
          body: upstreamBody,
          redirect: 'manual',
          // Node fetch requires duplex when the body is a web ReadableStream (#166).
          ...(streamBody ? ({ duplex: 'half' } as RequestInit) : {}),
        },
      )
    }
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      await writeOutcome(auditFields(413))
      if (quotaReserved || transferPlan.mode === 'link_outcome') await settleUploadQuota('release')
      return rejectBodyTooLarge(user, via, method, pathname, err.maxBytes, {
        namespace: classified.namespace,
        repo: classified.repo,
      })
    }
    await writeOutcome(auditFields(502))
    if (quotaReserved || transferPlan.mode === 'link_outcome') await settleUploadQuota('release')
    throw err
  }
  if (!upstream) {
    await writeOutcome(auditFields(503))
    if (quotaReserved || transferPlan.mode === 'link_outcome') await settleUploadQuota('release')
    return changeUnavailableResponse()
  }

  let responseBody: BodyInit | null = upstream.body
  const upstreamIsJson = (upstream.headers.get('content-type') ?? '').includes('application/json')

  const filteredCatalog = await filterNamespaceCatalog(user, method, pathname, upstream)
  if (filteredCatalog !== null) responseBody = filteredCatalog

  const stampedDetail = await stampRepositoryIdOnRepoDetail(method, pathname, upstream)
  if (stampedDetail !== null) responseBody = stampedDetail

  if (outcomeIntentId()) {
    // Buffered once: the dataset versions and the lineage op both read the answer, and the caller is served it.
    let buffered: string | undefined
    if (upstream.ok && upstreamIsJson && typeof responseBody !== 'string') {
      try {
        buffered = await upstream.text()
      } catch {
        buffered = undefined
      }
      if (buffered !== undefined) responseBody = buffered
    } else if (typeof responseBody === 'string') {
      buffered = responseBody
    }

    const versions = datasetVersions.after(upstream, buffered)
    // Create Intent stays open until complete (#167) — Outcome only on failure here.
    const deferSuccessOutcome = Boolean(openIntentKey && upstream.ok)
    if (deferSuccessOutcome && openIntentKey && intent) {
      await rememberUploadIntent(openIntentKey, intent.id, undefined, {
        sha256Claim: createSha256Claim,
        clientAssertedName: createClientAsserted.name,
        clientAssertedMtime: createClientAsserted.mtime,
      })
    } else if (quotaReserved) {
      await settleUploadQuota('release')
      quotaReserved = false
    }
    let auditEvent: AuditEvent | null | undefined
    if (!deferSuccessOutcome) {
      let change: AuditChange
      try {
        change = proxyMutationChange({
          action: classified.action,
          upstreamOk: upstream.ok,
          namespace: ns,
          repo,
          branch: datasetVersions.branch(),
          base: datasetVersions.base(),
          head: versions.dataset?.head,
          fileDeltas: await lineage.fileDeltas(upstream),
          paths: workspaceFilePathsFromPathname(pathname),
          repositoryId:
            classified.action === 'repo.create'
              ? createdPhysical?.repositoryId
              : physicalRepo?.repositoryId,
          workspaceId:
            (typeof classified.detail?.workspace_id === 'string'
              ? classified.detail.workspace_id
              : undefined) ??
            bodyWorkspaceId ??
            workspaceIdFromAnswer(buffered),
          ...(metadataBefore && metadataAfter
            ? { metadataBefore, metadataAfter }
            : {}),
        })
      } catch (err) {
        if (!(err instanceof NoChangeError)) throw err
        // The upstream already answered, but nothing changed: refuse, and audit no mutation.
        await writeOutcome({ ...auditFields(400), change: EMPTY_AUDIT_CHANGE })
        return noChangeResponse()
      }
      let sha256Detail: Record<string, unknown> = {}
      let transferManifest: TransferManifest | undefined
      let outcomeStatus = upstream.status
      if (upstream.ok && linkedSha256Claim && ns && repo && uploadIdForVerify) {
        if (preVerifiedSha256) {
          sha256Detail = { sha256: preVerifiedSha256, sha256_ok: true }
        } else {
          const verified = await verifyUploadSha256AtComplete({
            claim: linkedSha256Claim,
            namespace: ns,
            repo,
            uploadId: uploadIdForVerify,
            readBlob: readBlobForVerify,
          })
          if (verified.status === 'verified') {
            sha256Detail = { sha256: verified.digest, sha256_ok: true }
          } else if (verified.status === 'mismatch') {
            outcomeStatus = 422
            sha256Detail = hashMismatchOutcomeDetail({
              digest: verified.digest,
              claim: verified.claim,
              uploadId: uploadIdForVerify,
            })
            await alertUploadHashMismatch({
              namespace: ns,
              repo,
              uploadId: uploadIdForVerify,
              claim: verified.claim,
              digest: verified.digest,
            })
          } else if (verified.status === 'unread') {
            outcomeStatus = 503
            sha256Detail = {
              sha256_claim: verified.claim,
              sha256_ok: false,
              sha256_error: 'unread',
            }
          }
        }
      }
      const verifiedDigest =
        typeof sha256Detail.sha256 === 'string' ? sha256Detail.sha256 : undefined
      if (
        upstream.ok &&
        outcomeStatus < 400 &&
        verifiedDigest &&
        transferPlan.mode === 'link_outcome'
      ) {
        const path =
          linkedClientAsserted.name?.trim() ||
          (typeof (signatureBody as { file_name?: unknown })?.file_name === 'string'
            ? String((signatureBody as { file_name: string }).file_name).trim()
            : '') ||
          uploadIdForVerify ||
          'upload'
        transferManifest = buildChunkedUploadManifest({
          path,
          sha256: verifiedDigest,
          clientAsserted: linkedClientAsserted,
        })
      } else if (
        upstream.ok &&
        outcomeStatus < 400 &&
        classified.action === 'import.zip' &&
        zipTransferManifest
      ) {
        transferManifest = zipTransferManifest
      } else if (
        upstream.ok &&
        outcomeStatus < 400 &&
        classified.action === 'commit.publish' &&
        ns &&
        repo
      ) {
        // #186 / Q25: CLI push complete → commit-level SHA-256 transfer manifest.
        const pushCommit =
          (typeof classified.detail?.commit_id === 'string'
            ? classified.detail.commit_id.trim()
            : '') ||
          (buffered
            ? (() => {
                try {
                  return parseCommitIdFromJson(JSON.parse(buffered) as unknown) ?? ''
                } catch {
                  return ''
                }
              })()
            : '')
        if (pushCommit) {
          try {
            transferManifest = await deriveCommitTransferManifest({
              kind: 'cli_push',
              namespace: physicalRepo?.namespaceId ?? ns,
              repo: physicalRepo?.repositoryId ?? repo,
              commitId: pushCommit,
            })
            sha256Detail = { ...sha256Detail, commit_id: pushCommit }
          } catch (err) {
            console.error('[mice-auth] push transfer manifest failed', err)
            await writeOutcome({
              ...auditFields(503, versions),
              change: EMPTY_AUDIT_CHANGE,
              detail: {
                ...auditFields(503).detail,
                commit_id: pushCommit,
                reason: 'transfer_manifest_unavailable',
              },
            })
            return new Response(
              JSON.stringify({
                status: 'error',
                status_message: 'unavailable',
                error: {
                  detail: 'Could not derive commit transfer manifest for push',
                  code: 'transfer_manifest_unavailable',
                },
              }),
              { status: 503, headers: { 'content-type': 'application/json' } },
            )
          }
        }
      }
      const outcomeFields = auditFields(outcomeStatus, versions)
      const outcomePartial = {
        ...outcomeFields,
        change: outcomeStatus === 422 ? EMPTY_AUDIT_CHANGE : change,
        detail: {
          ...outcomeFields.detail,
          ...sha256Detail,
          ...(transferManifest
            ? transferManifestOutcomeDetail(transferManifest)
            : {}),
          ...(mergeAuthors
            ? selfMergeAuditDetail(user, mergeAuthors, { allow: true })
            : {}),
        },
      }
      // Successful transfer with manifest: Outcome projection + one lineage op, same txn (#177).
      if (
        transferManifest &&
        upstream.ok &&
        outcomeStatus < 400 &&
        ns &&
        repo
      ) {
        const intentId = outcomeIntentId()
        if (!intentId) {
          await settleUploadQuota('release')
          return new Response(
            JSON.stringify({
              status: 'error',
              status_message: 'unavailable',
              error: {
                detail: 'Transfer Outcome missing Intent linkage',
                code: 'transfer_lineage_failed',
              },
            }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          )
        }
        let commitId: string | undefined
        if (buffered !== undefined) {
          try {
            commitId = parseCommitIdFromJson(JSON.parse(buffered) as unknown)
          } catch {
            /* ignore */
          }
        }
        const branch =
          typeof classified.detail?.branch === 'string'
            ? classified.detail.branch
            : undefined
        const linked = await appendOutcomeWithTransferLineage(intentId, outcomePartial, {
          namespace: ns,
          repo,
          ...(branch ? { branch } : {}),
          actor: actorFromUser(user),
          via,
          ...(commitId ? { commitId } : {}),
          manifest: transferManifest,
        })
        if (!linked) {
          await settleUploadQuota('release')
          return new Response(
            JSON.stringify({
              status: 'error',
              status_message: 'unavailable',
              error: {
                detail: 'Transfer lineage / Outcome projection failed',
                code: 'transfer_lineage_failed',
              },
            }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          )
        }
        auditEvent = linked.event
      } else {
        auditEvent = await writeOutcome(outcomePartial)
      }
      if (outcomeStatus === 422) {
        await settleUploadQuota('release')
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'hash_mismatch',
            error: {
              detail: 'SHA-256 claim does not match assembled upload',
              code: 'sha256_mismatch',
              ...(typeof sha256Detail.sha256 === 'string'
                ? { sha256: sha256Detail.sha256 }
                : {}),
              ...(typeof sha256Detail.sha256_claim === 'string'
                ? { sha256_claim: sha256Detail.sha256_claim }
                : {}),
            },
          }),
          { status: 422, headers: { 'content-type': 'application/json' } },
        )
      }
      if (outcomeStatus === 503 && sha256Detail.sha256_error === 'unread') {
        await settleUploadQuota('release')
        return new Response(
          JSON.stringify({
            status: 'error',
            status_message: 'unavailable',
            error: {
              detail: 'Could not stream upload for SHA-256 verification',
              code: 'sha256_unread',
            },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        )
      }
      if (transferPlan.mode === 'link_outcome') {
        if (upstream.ok && outcomeStatus < 400) await settleUploadQuota('commit')
        else await settleUploadQuota('release')
      }
    }
    await lineage.after(upstream, buffered, auditEvent?.id)

    // Tip moved → mark open MRs that pin this branch as stale (#158).
    if (upstream.ok && mutating && ns && repo) {
      try {
        await markStaleAfterProxiedTipWrite({
          namespace: ns,
          repo,
          action: classified.action,
          pathname,
          detailBranch:
            typeof classified.detail?.branch === 'string'
              ? classified.detail.branch
              : undefined,
        })
      } catch {
        /* best-effort; list/detail/signing-preview reconcile is the safety net */
      }
    }

    // Create: AuthZ was minted before oxen; stamp id + restore display names on the answer.
    if (
      upstream.ok &&
      createdPhysical &&
      ns &&
      repo &&
      typeof responseBody === 'string'
    ) {
      responseBody = await finalizeProxiedRepoCreate(user, ns, repo, responseBody, {
        initialCommitMessage,
        branches: createBranches,
        signatureId,
      })
    }
  }

  // GET list/detail must be buffered too — otherwise clients see oxen UUID keys and navigate to them.
  if (upstream.ok && upstreamIsJson && typeof responseBody !== 'string' && responseBody != null) {
    try {
      responseBody =
        responseBody === upstream.body
          ? await upstream.text()
          : await new Response(responseBody).text()
    } catch {
      /* leave body as-is */
    }
  }

  // Swap physical UUID keys in oxen JSON back to display names for clients.
  if (typeof responseBody === 'string' && upstreamIsJson) {
    responseBody = await mapPhysicalResponseToDisplay(responseBody, {
      createdPhysical,
      displayNs: ns,
      displayRepo: repo,
    })
    const { rewriteCommitAuthorsInOxenJson } = await import('../../merge/index.js')
    responseBody = await rewriteCommitAuthorsInOxenJson(responseBody)
  }

  const resHeaders = new Headers()
  upstream.headers.forEach((value, key) => {
    if (HOP_BY_HOP.has(key.toLowerCase())) return
    resHeaders.set(key, value)
  })
  // Body may have been rewritten (namespace ACL filter / lineage buffer).
  if (typeof responseBody === 'string') {
    resHeaders.delete('content-length')
  }
  return new Response(responseBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: resHeaders,
  })
}
