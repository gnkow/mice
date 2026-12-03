/**
 * Deep module: filesystem free-space backstop under oxen (#184 / Q13).
 *
 * No boot-time reserved quota size. When OXEN_DATA_DIR is set, create admits
 * against live free bytes on that volume (the volume size is the hard ceiling).
 * Unset skips the check (local/dev without the oxen mount).
 */

import { statfs } from 'node:fs/promises'

export const FILESYSTEM_QUOTA_EXCEEDED = 'filesystem_quota_exceeded' as const
export const FILESYSTEM_UNAVAILABLE = 'filesystem_unavailable' as const

export type FilesystemQuotaDecision =
  | { ok: true }
  | {
      ok: false
      code: typeof FILESYSTEM_QUOTA_EXCEEDED
      availableBytes: number
      requestedBytes: number
    }

export type OxenVolumeCapacityResult =
  | { ok: true; skipped?: true }
  | {
      ok: false
      code: typeof FILESYSTEM_QUOTA_EXCEEDED
      availableBytes: number
      requestedBytes: number
    }
  | { ok: false; code: typeof FILESYSTEM_UNAVAILABLE; detail: string }

export type OxenFreeSpaceProbe = (path: string) => Promise<{ availableBytes: number }>

/** Pure: refuse when the declared upload cannot fit in free space. */
export function filesystemQuotaDecision(
  requestedBytes: number,
  availableBytes: number,
): FilesystemQuotaDecision {
  if (requestedBytes > availableBytes) {
    return {
      ok: false,
      code: FILESYSTEM_QUOTA_EXCEEDED,
      availableBytes,
      requestedBytes,
    }
  }
  return { ok: true }
}

async function defaultFreeSpaceProbe(path: string): Promise<{ availableBytes: number }> {
  const s = await statfs(path)
  const block = Number(s.bsize)
  const avail = Number(s.bavail)
  if (!Number.isFinite(block) || block <= 0 || !Number.isFinite(avail) || avail < 0) {
    throw new Error(`statfs returned unusable free-space values for ${path}`)
  }
  return { availableBytes: block * avail }
}

let freeSpaceProbe: OxenFreeSpaceProbe = defaultFreeSpaceProbe

/** Test seam: replace the live statfs probe. */
export function useOxenFreeSpaceProbe(probe: OxenFreeSpaceProbe): void {
  freeSpaceProbe = probe
}

export function resetOxenFreeSpaceProbe(): void {
  freeSpaceProbe = defaultFreeSpaceProbe
}

function oxenDataDir(): string | undefined {
  const raw = process.env.OXEN_DATA_DIR?.trim()
  if (!raw) return undefined
  return raw.replace(/\/$/, '')
}

/**
 * Admit declared create size against live free space on the oxen volume.
 * Skips when OXEN_DATA_DIR is unset (no reserved size configured at boot).
 */
export async function assertOxenVolumeCapacity(
  requestedBytes: number,
): Promise<OxenVolumeCapacityResult> {
  const path = oxenDataDir()
  if (!path) return { ok: true, skipped: true }

  let availableBytes: number
  try {
    ;({ availableBytes } = await freeSpaceProbe(path))
  } catch (error) {
    return {
      ok: false,
      code: FILESYSTEM_UNAVAILABLE,
      detail: String(error),
    }
  }

  const decision = filesystemQuotaDecision(requestedBytes, availableBytes)
  if (!decision.ok) return decision
  return { ok: true }
}
