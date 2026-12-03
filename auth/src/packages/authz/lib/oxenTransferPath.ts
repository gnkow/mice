/**
 * Deep module: oxen push/chunked-upload transport paths.
 *
 * Owns create → chunk → complete classification for audit labels and the
 * Write-floor authz action (`push`). Callers (classifyPath / interpretRequest)
 * stay thin; transfer vocabulary lives here (data-transfer #162).
 *
 * ADR 0002: push transport authorises as Write; version QUERY stays Read.
 */

export type TransferPhase =
  | 'create'
  | 'chunk'
  | 'complete'
  | 'cancel'
  | 'versions.query'
  | 'read'
  | null

export type TransferClassification = {
  /** Audit / ledger action. */
  action: 'commit.upload' | 'commit.publish' | 'versions.query' | 'repo.read'
  recognized: true
  detail?: Record<string, unknown>
  /** Which transfer phase this path is (null when only a read of the area). */
  phase: TransferPhase
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * Classify `/commits/…` under a repo. Returns null when this is not a commits
 * sub-route (caller continues other classifiers).
 */
export function classifyCommitsTransfer(
  method: string,
  rest: string[],
): TransferClassification | 'unclassified' | null {
  if (rest[0] !== 'commits') return null
  const m = method.toUpperCase()
  const isRead = m === 'GET' || m === 'HEAD'

  if (rest.length === 3 && rest[2] === 'complete' && m === 'POST') {
    const uploadId = safeDecode(rest[1]!)
    return {
      action: 'commit.publish',
      recognized: true,
      detail: { commit_id: uploadId, upload_id: uploadId },
      phase: 'complete',
    }
  }
  // Create (`…/commits/upload`) or mid-stream chunk POSTs.
  if (m === 'POST' && (rest[1] === 'upload' || rest.length >= 2)) {
    const isCreate = rest[1] === 'upload' && rest.length === 2
    const uploadId = rest[1] && rest[1] !== 'upload' ? safeDecode(rest[1]) : undefined
    return {
      action: 'commit.upload',
      recognized: true,
      detail: uploadId ? { commit_id: uploadId, upload_id: uploadId } : undefined,
      phase: isCreate ? 'create' : 'chunk',
    }
  }
  if (isRead) return { action: 'repo.read', recognized: true, phase: 'read' }
  return 'unclassified'
}

/**
 * Classify `/versions/…` under a repo. Returns null when not a versions route.
 */
export function classifyVersionsTransfer(
  method: string,
  rest: string[],
): TransferClassification | 'unclassified' | null {
  if (rest[0] !== 'versions') return null
  const m = method.toUpperCase()
  const isRead = m === 'GET' || m === 'HEAD'

  if (m === 'QUERY') {
    return { action: 'versions.query', recognized: true, phase: 'versions.query' }
  }
  // Explicit user cancel (#189) — Write-floor, handled by the BFF (not oxen).
  if (m === 'POST' && rest.length === 3 && rest[2] === 'cancel' && rest[1] && rest[1] !== 'uploads') {
    const uploadId = safeDecode(rest[1])
    return {
      action: 'commit.upload',
      recognized: true,
      phase: 'cancel',
      detail: { upload_id: uploadId },
    }
  }
  // Version create / chunk PUT/POST / upload-session parts (authz → push @ write).
  if (m === 'POST' || m === 'PUT') {
    const versionId = rest[1] && rest[1] !== 'uploads' ? safeDecode(rest[1]) : undefined
    const isLegacyChunk = rest.length >= 3 && rest[2] === 'chunks'
    const isLegacyComplete = rest.length >= 3 && rest[2] === 'complete' && m === 'POST'
    const isSessionPart =
      rest[1] === 'uploads' && rest.length >= 5 && rest[3] === 'parts'
    const sessionId =
      rest[1] === 'uploads' && rest[2] && rest[2] !== 'parts' ? safeDecode(rest[2]) : undefined
    const uploadId = versionId ?? sessionId
    const phase: TransferPhase =
      isLegacyChunk || isSessionPart ? 'chunk' : isLegacyComplete ? 'complete' : 'create'
    return {
      action: 'commit.upload',
      recognized: true,
      phase,
      ...(uploadId ? { detail: { upload_id: uploadId } } : {}),
    }
  }
  if (isRead) return { action: 'repo.read', recognized: true, phase: 'read' }
  return 'unclassified'
}

/**
 * Authorization action for a transfer path. Audit may say commit.upload /
 * commit.publish; authz still uses `push` (Write) or `versions.query` (Read).
 */
export function authzActionForTransfer(
  method: string,
  pathname: string,
  auditAction: string,
): string {
  const m = method.toUpperCase()
  // BFF-only clone evidence (#187) — keep Read-floor authz action.
  if (auditAction === 'transfer.clone') return auditAction
  const rest = pathname.replace(/\/+$/, '').match(/^\/api\/repos\/[^/]+\/[^/]+\/(commits|versions)(\/.*)?$/)
  if (!rest) return auditAction
  if (rest[1] === 'versions' && m === 'QUERY' && !rest[2]) return 'versions.query'
  if (m === 'GET' || m === 'HEAD') return auditAction
  return 'push'
}

/** True when this authz action is the Write-floor transfer surface. */
export function isTransferWriteAuthz(authzAction: string): boolean {
  return authzAction === 'push'
}
