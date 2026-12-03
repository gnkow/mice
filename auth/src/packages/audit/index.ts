/**
 * Public entry point for the audit module.
 * Intentional surface: append / query / readiness / observer / schedule / types.
 * Niche helpers remain importable via root strangler shims (`auth/src/audit*.ts`).
 */

// --- types ---
export type {
  AuditActor,
  AuditChange,
  AuditEvent,
  AuditInput,
  AuditPhase,
  AuditQuery,
  AuditReadiness,
  AuditResource,
  AuditVerification,
  AuditVia,
  TrackedReason,
} from './lib/audit.js'
export { AuditStoreError } from './lib/audit.js'

// --- observer / schedule / readiness / verify ---
export {
  setAuditObserver,
  startAuditVerifySchedule,
  auditReadiness,
  composeAuditReadiness,
  verifyAudit,
  initAudit,
  auditChainBlocked,
  acknowledgeAuditBreak,
  useAuditLedger,
} from './lib/audit.js'

// --- append / intent-outcome ---
export {
  actorFromUser,
  appendAudit,
  appendIntent,
  appendOutcome,
  appendOutcomeWithTransferLineage,
  appendOutcomeFor,
  beginTrackedIntent,
  trackIntent,
  trackedIntent,
  assertIntentAction,
  IntentActionError,
  FORBIDDEN_INTENT_ACTIONS,
  EMPTY_AUDIT_CHANGE,
  requireAuditChange,
  auditChange,
  isEmptyAuditChange,
  NoChangeError,
  AuditChangeCaptureError,
  AUDIT_UNAVAILABLE_MESSAGE,
} from './lib/audit.js'

export { auditMutation } from './lib/auditMutation.js'
export { replayAuditQueryIndex, verifyAuditQueryIndex } from './lib/auditQueryIndex.js'
export { carryFromIntent, orphanIntents } from './lib/auditIntentOutcome.js'
export {
  createMemoryUploadIntentStore,
  parseUploadAuditKey,
  planTransferAudit,
  rememberUploadIntent,
  uploadAuditKey,
  uploadIntentStore,
  useUploadIntentStore,
} from './lib/chunkedUploadAudit.js'
export type {
  ExpiredUploadEntry,
  TransferAuditPlan,
  UploadIntentRecord,
  UploadIntentStore,
} from './lib/chunkedUploadAudit.js'
export {
  DEFAULT_UPLOAD_ABANDON_TTL_MS,
  UPLOAD_ABANDONED_FAILURE_CLASS,
  abandonOutcomeDetail,
  isUploadExpired,
  startUploadAbandonSchedule,
  sweepAbandonedUploads,
} from './lib/uploadAbandon.js'
export type {
  AbandonScheduleDeps,
  AbandonSweepDeps,
  AbandonSweepResult,
  ChunkCleanupRef,
  ChunkCleanupResult,
} from './lib/uploadAbandon.js'
export {
  UPLOAD_CANCELED_FAILURE_CLASS,
  cancelOpenUpload,
  cancelOutcomeDetail,
} from './lib/uploadCancel.js'
export type {
  CancelOpenUploadDeps,
  CancelOpenUploadResult,
} from './lib/uploadCancel.js'
export {
  parseClientSha256Claim,
  sha256HexOf,
  uploadBlobReader,
  useUploadBlobReader,
  verifyUploadSha256AtComplete,
} from './lib/uploadSha256.js'
export type {
  UploadBlobReader,
  UploadSha256VerifyResult,
} from './lib/uploadSha256.js'
export {
  HASH_MISMATCH_FAILURE_CLASS,
  alertUploadHashMismatch,
  hashMismatchNotification,
  hashMismatchOutcomeDetail,
  initUploadHashMismatchAlert,
} from './lib/uploadHashMismatch.js'
export type { HashMismatchNotifyEvent } from './lib/uploadHashMismatch.js'
export {
  CONCURRENT_UPLOADS_EXCEEDED,
  STORAGE_QUOTA_EXCEEDED,
  UPLOAD_TOO_LARGE,
  exceedsLimit,
  parseDeclaredUploadSize,
  tighterLimit,
} from './lib/uploadQuota.js'
export type { DeclaredUploadSize } from './lib/uploadQuota.js'
export {
  FILESYSTEM_QUOTA_EXCEEDED,
  FILESYSTEM_UNAVAILABLE,
  assertOxenVolumeCapacity,
  filesystemQuotaDecision,
  resetOxenFreeSpaceProbe,
  useOxenFreeSpaceProbe,
} from './lib/oxenFsBackstop.js'
export type {
  FilesystemQuotaDecision,
  OxenFreeSpaceProbe,
  OxenVolumeCapacityResult,
} from './lib/oxenFsBackstop.js'
export {
  DEFAULT_MAX_CONCURRENT_UPLOADS,
  DEFAULT_ZIP_MAX_DEPTH,
  DEFAULT_ZIP_MAX_ENTRIES,
  DEFAULT_ZIP_MAX_RATIO,
  DEFAULT_ZIP_MAX_UNCOMPRESSED_BYTES,
  getTransferLimits,
  normalizePositiveInt,
  normalizeTransferLimitsBody,
  parseConcurrentEnv,
  parseOptionalByteEnv,
  parsePositiveIntEnv,
  productDefaultTransferLimits,
  resetTransferLimitsToDefaults,
  seedTransferLimitsFromEnv,
  setTransferLimits,
  transferLimitsSnapshot,
} from './lib/transferLimits.js'
export {
  TRANSFER_MANIFEST_SCHEMA,
  buildChunkedUploadManifest,
  buildZipImportManifest,
  digestTransferManifest,
  dosDateTimeToIso,
  parseClientAssertedFileMeta,
  transferLineageDetail,
  transferManifestOutcomeDetail,
} from './lib/transferManifest.js'
export type {
  ClientAssertedFileMeta,
  TransferManifest,
  TransferManifestFile,
  TransferManifestKind,
} from './lib/transferManifest.js'
export {
  buildCommitTransferManifest,
  commitTreeLister,
  deriveCommitTransferManifest,
  useCommitTreeLister,
} from './lib/commitTransferManifest.js'
export type {
  CommitTransferKind,
  CommitTreeEntry,
  CommitTreeLister,
} from './lib/commitTransferManifest.js'
export {
  buildTransferLineageOp,
  projectOutcomeWithTransferLineage,
} from './lib/transferLineage.js'
export type { TransferLineageWrite } from './lib/transferLineage.js'
export type { TransferLimits, TransferLimitsPatch } from './lib/transferLimits.js'
export {
  abandonUploadQuota,
  abandonUploadQuotaForDisplay,
  commitUploadQuota,
  namespaceQuotaUsedBytes,
  releaseUploadQuota,
  repositoryQuotaUsedBytes,
  reserveUploadQuota,
  sweepExpiredUploadQuota,
} from './lib/uploadQuotaStore.js'
export type {
  ReserveUploadQuotaInput,
  ReserveUploadQuotaResult,
  UploadQuotaState,
} from './lib/uploadQuotaStore.js'
export {
  alertBulkExport,
  bulkExportNotification,
  decideExportAlerts,
  exportAlertThresholds,
  exportAuditDetail,
  initExportAlert,
  recordExportRate,
  resetExportRateWindow,
} from './lib/exportAudit.js'
export type { ExportAlertNotifyEvent, ExportAuditDetail } from './lib/exportAudit.js'
export { intentReasonFields } from './lib/auditReasonFields.js'

// --- query / export ---
export {
  queryAudit,
  queryAuditForExport,
  readAuditAfter,
  readAuditAfterWithSeq,
  listAllAuditEvents,
  auditFacets,
  auditEventsToCsv,
  csvCell,
  buildAuditExportBundle,
  EXPORT_MAX_ROWS,
  AUDIT_CSV_COLUMNS,
  applyAuditQueryFilters,
  eventJobIds,
  eventSessionIds,
  eventWorkspaceIds,
  auditResourceUri,
} from './lib/audit.js'

// --- high-traffic fail-closed / reason / capture (composition + guards) ---
export {
  AUDIT_UNAVAILABLE_RETRY_AFTER_SEC,
  AUDIT_UNAVAILABLE_STATUS,
  auditUnavailableJson,
  auditUnavailablePayload,
  auditUnavailableResponse,
} from './lib/auditFailClosed.js'
export type { AuditUnavailablePayload } from './lib/auditFailClosed.js'

export {
  AuditDetailPolicyError,
  FORBIDDEN_DETAIL_KEYS,
  validateAuditDetail,
} from './lib/auditDetailPolicy.js'

export {
  createExemptActions,
  declareReason,
  declaredChangeControlId,
  isDatasetMutation,
  mutationNeedsReason,
  REASON_HEADER,
  reasonRequiredActions,
  resolveReason,
} from './lib/auditReason.js'
export type { ReasonRejection, ReasonSource, ResolvedReason } from './lib/auditReason.js'

export { captureBefore, pickSnapshot } from './lib/auditCapture.js'

export {
  AUDITOR_CANNOT_SIGN,
  AUDITOR_MFA_REASON,
  decideAclBypassRead,
  decideAuditorAdmission,
  decideAuditorCannotSign,
  decideAuditorMfa,
} from './lib/auditorAccess.js'


export { initAuditOutage } from './lib/auditOutage.js'
export {
  reportAuditDegradation,
  currentAuditOutage,
  listAuditOutages,
  immudbHaAttested,
  immudbHaStatus,
} from './lib/auditOutage.js'

export * from './lib/auditActor.js'

export * from './lib/auditAppend.js'

export * from './lib/auditChange.js'

export * from './lib/auditDataset.js'

export * from './lib/auditExport.js'

export * from './lib/auditIntentAction.js'

export * from './lib/auditLedger.js'

export * from './lib/auditQuery.js'

export * from './lib/auditSnapshot.js'

export * from './lib/auditTypes.js'

export * from './lib/auditVerify.js'
