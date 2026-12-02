/**
 * Deep module: Pin-then-export (#178 / Q20).
 *
 * Archive export must freeze a commit id (Pin), not a moving branch tip.
 * Branch names resolve to the live tip once; that commit is what oxen streams.
 */

const COMMIT_PIN = /^[0-9a-f]{16,64}$/i
const EXPORT_DOWNLOAD = '/export/download/'

/** True when `ref` is already a commit-id Pin (oxen hex). */
export function looksLikeExportPin(ref: string): boolean {
  return COMMIT_PIN.test(ref.trim())
}

/**
 * Replace the revision segment after `/export/download/` with a Pin.
 * Returns null when the path is not an export download.
 */
export function pinExportDownloadPath(pathname: string, pin: string): string | null {
  const i = pathname.indexOf(EXPORT_DOWNLOAD)
  if (i < 0) return null
  const prefix = pathname.slice(0, i + EXPORT_DOWNLOAD.length)
  const rest = pathname.slice(i + EXPORT_DOWNLOAD.length)
  const slash = rest.indexOf('/')
  const tail = slash >= 0 ? rest.slice(slash) : ''
  return `${prefix}${encodeURIComponent(pin)}${tail}`
}

export type ExportPinResolve =
  | { ok: true; pin: string; fromBranch?: string }
  | { ok: false; error: string }

/**
 * Resolve the export revision to a frozen Pin.
 * Commit ids pass through; branch names need a tip lookup.
 */
export async function resolveExportPin(input: {
  revision: string | undefined
  resolveBranchTip: (branch: string) => Promise<string | undefined>
}): Promise<ExportPinResolve> {
  const revision = input.revision?.trim()
  if (!revision) {
    return { ok: false, error: 'Export requires a branch or commit Pin' }
  }
  if (looksLikeExportPin(revision)) {
    return { ok: true, pin: revision.toLowerCase() }
  }
  const tip = (await input.resolveBranchTip(revision))?.trim()
  if (!tip || !looksLikeExportPin(tip)) {
    return {
      ok: false,
      error: `Could not resolve branch "${revision}" to a commit Pin for export`,
    }
  }
  return { ok: true, pin: tip.toLowerCase(), fromBranch: revision }
}
