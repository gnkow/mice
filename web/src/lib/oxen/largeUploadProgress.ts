import type { LargeUploadProgress } from './api'

/** Human-readable phase for the upload modal status line. */
export function largeUploadPhaseLabel(
  phase: LargeUploadProgress['phase'] | null | undefined,
): string {
  switch (phase) {
    case 'hash':
      return 'Hashing'
    case 'create':
      return 'Preparing'
    case 'chunks':
      return 'Uploading'
    case 'complete':
      return 'Finalizing'
    case 'commit':
      return 'Committing'
    default:
      return 'Uploading'
  }
}

/** Percent for the progress bar (0–100). */
export function largeUploadPercent(progress: LargeUploadProgress | null | undefined): number {
  if (!progress || progress.totalBytes <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((progress.bytesSent / progress.totalBytes) * 100)))
}

/**
 * First paint for a large-file upload: show a bar immediately so the modal is
 * never busy with a blank progress region.
 */
export function initialLargeUploadProgress(
  fileSize: number,
  chunkSize: number,
): LargeUploadProgress {
  const chunksTotal = Math.max(1, Math.ceil(Math.max(0, fileSize) / Math.max(1, chunkSize)))
  return {
    phase: 'create',
    bytesSent: 0,
    totalBytes: Math.max(0, fileSize),
    chunksDone: 0,
    chunksTotal,
  }
}

/** Status line shown above the bar while an upload is active or paused. */
export function largeUploadStatusText(input: {
  paused: boolean
  fileName: string | null
  phase: LargeUploadProgress['phase'] | null | undefined
  /** Stop clicked; waiting for in-flight hash/chunk work to abort. */
  stopping?: boolean
}): string {
  const name = input.fileName?.trim() || 'file'
  if (input.stopping) return `Stopping ${name}`
  if (input.paused) return `Stopped at ${name}`
  return `${largeUploadPhaseLabel(input.phase)} ${name}`
}

/**
 * Modal field reset must only run when the dialog newly opens — not while an
 * upload is in flight (otherwise progress/currentFile are wiped and the UI
 * shows Stop with a blank bar).
 */
export function shouldResetUploadModalFields(input: {
  modalNewlyOpened: boolean
  uploadInFlight: boolean
}): boolean {
  return input.modalNewlyOpened && !input.uploadInFlight
}
