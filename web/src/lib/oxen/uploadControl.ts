/**
 * Pure helpers for large-upload Stop / Resume / complete.
 * Keep these free of React so interrupt + resume stay testable.
 */

export type UploadAbortIntent = 'stop' | 'cancel'

/** What the UI should do when an in-flight upload is aborted. */
export function resolveUploadAbortAction(
  intent: UploadAbortIntent | null | undefined,
  opts?: { alreadyPaused?: boolean },
): 'pause' | 'close' {
  if (intent === 'stop' || opts?.alreadyPaused) return 'pause'
  return 'close'
}

/**
 * True when the BFF should receive an explicit upload cancel (#189).
 * Stop/Resume keep the Intent open; Cancel (and Escape/backdrop close) do not.
 */
export function shouldServerCancelUpload(
  intent: UploadAbortIntent | null | undefined,
  opts?: { alreadyPaused?: boolean },
): boolean {
  return resolveUploadAbortAction(intent, opts) === 'close'
}

/**
 * Resume must wait until Stop's in-flight task has settled.
 * Showing Resume while a chunk PUT is still running starts a second upload
 * on top of the first (progress keeps moving; checkpoint races).
 */
export function canResumeUpload(input: {
  busy: boolean
  stopping: boolean
  paused: boolean
}): boolean {
  return input.paused && !input.busy && !input.stopping
}

/** Drop progress callbacks after Stop/Cancel so the bar cannot keep crawling. */
export function shouldApplyUploadProgress(input: {
  aborted?: boolean
  paused?: boolean
  stopping?: boolean
}): boolean {
  return !input.aborted && !input.paused && !input.stopping
}

/** True when a settled task belongs to an older Upload/Resume click. */
export function isStaleUploadGeneration(taskGen: number, currentGen: number): boolean {
  return taskGen !== currentGen
}

/**
 * Outcome for a task that settled after AbortSignal fired.
 * Resume bumps generation first so the stopped task cannot close the modal.
 */
export function settleUploadAbort(input: {
  taskGen: number
  currentGen: number
  intent: UploadAbortIntent | null | undefined
  alreadyPaused?: boolean
}): 'ignore' | 'pause' | 'close' {
  if (isStaleUploadGeneration(input.taskGen, input.currentGen)) return 'ignore'
  return resolveUploadAbortAction(input.intent, {
    alreadyPaused: input.alreadyPaused,
  })
}

/**
 * Oxen's /complete compares client `num_chunks` to how many chunk files exist.
 * Always the full-file chunk count — never the resume slice length.
 */
export function completeNumChunks(fileSize: number, chunkSize: number): number {
  if (fileSize <= 0 || chunkSize <= 0) return 1
  return Math.max(1, Math.ceil(fileSize / chunkSize))
}

/**
 * Skip versions/create when resuming mid-file so oxen does not reset the
 * chunk directory (which would leave only the resume-slice chunks on disk).
 */
export function shouldSkipVersionCreate(resumeOffset: number): boolean {
  return resumeOffset > 0
}

/**
 * True when a resume attempt failed because oxen no longer has the chunk
 * directory (stale checkpoint, wiped create, or complete-only retry).
 * Caller should clear the checkpoint and re-upload from offset 0.
 * Never restarts after an intentional Stop/Cancel abort — that looks like
 * the upload "automatically resumed".
 */
export function shouldRestartUploadFromZero(
  err: unknown,
  opts: { resumedFromOffset: number; signal?: AbortSignal | null },
): boolean {
  if (opts.signal?.aborted) return false
  if (isUploadAbortError(err)) return false
  if (!(opts.resumedFromOffset > 0)) return false
  const text = errorText(err).toLowerCase()
  if (!text) return false
  return (
    text.includes('internal_server_error') ||
    text.includes('no such file or directory') ||
    text.includes('notfound') ||
    text.includes('not found') ||
    text.includes('number of chunks does not match') ||
    /chunk upload failed \(404\)/.test(text) ||
    /chunk upload failed \(500\)/.test(text)
  )
}

/** AbortError / user-aborted fetch — including non-DOMException shapes. */
export function isUploadAbortError(err: unknown): boolean {
  if (
    typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    err.name === 'AbortError'
  ) {
    return true
  }
  if (err instanceof Error && err.name === 'AbortError') return true
  const text = errorText(err).toLowerCase()
  return (
    text.includes('aborted') ||
    text.includes('aborterror') ||
    text.includes('the operation was aborted') ||
    text.includes('the user aborted')
  )
}

/** Oxen content hashes are hex; strip leading zeros so local XXH and tip meta compare equal. */
export function normalizeOxenContentHash(hash: string | null | undefined): string {
  const h = (hash ?? '').trim().toLowerCase()
  if (!h) return ''
  return h.replace(/^0+/, '') || '0'
}

/** True when the tip already holds this content (same oxen version id / entry hash). */
export function sameOxenContentHash(
  localHash: string | null | undefined,
  remoteHash: string | null | undefined,
): boolean {
  const a = normalizeOxenContentHash(localHash)
  const b = normalizeOxenContentHash(remoteHash)
  return Boolean(a && b && a === b)
}

/** Prefer a human sentence over oxen's bare status_message codes. */
export function formatUploadErrorMessage(err: unknown): string {
  const text = errorText(err).trim()
  if (!text) return 'Upload failed'
  if (
    /^hash_mismatch$/i.test(text) ||
    /^sha256_mismatch$/i.test(text) ||
    /SHA-256 claim does not match/i.test(text)
  ) {
    return 'Upload refused: SHA-256 does not match the claimed digest. There is no override — contact an administrator if this keeps happening.'
  }
  if (/^internal_server_error$/i.test(text)) {
    return 'Upload failed on the server (missing or incomplete chunks). Try again — the upload will restart from the beginning if needed.'
  }
  if (/^no_?changes$/i.test(text)) {
    return 'Nothing to commit — this path already has the same content on the branch.'
  }
  // Chunk PUT sometimes returns the whole JSON body as Error.message.
  try {
    const parsed = JSON.parse(text) as {
      status_message?: string
      status_description?: string
      error?: { detail?: string }
    }
    const detail =
      parsed.error?.detail ||
      parsed.status_description ||
      parsed.status_message
    if (detail) return formatUploadErrorMessage(detail)
  } catch {
    /* not JSON */
  }
  return text
}

function errorText(err: unknown): string {
  if (typeof err === 'string') return err
  if (err instanceof Error) return err.message
  return ''
}
