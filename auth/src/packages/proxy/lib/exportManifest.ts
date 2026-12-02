/**
 * Deep module: export completeness manifest (#179 / Q6).
 *
 * Declares the frozen Pin, included file count, and any paths omitted
 * (authz or other) so an export is not a silent partial copy.
 * Packaging into a prepared artifact is #181.
 */

import { createHash } from 'node:crypto'

const EXPORT_DOWNLOAD = '/export/download/'

export const EXPORT_MANIFEST_FORMAT = 'mice-export-manifest/1' as const
export const EXPORT_MANIFEST_HEADER = 'x-mice-export-manifest'

export type ExportOmissionReason = 'authz' | 'other'

export type ExportOmission = {
  path: string
  reason: ExportOmissionReason
  detail?: string
}

export type ExportManifest = {
  format: typeof EXPORT_MANIFEST_FORMAT
  pin: string
  /** Export subtree relative to repo root; empty string = whole repo. */
  root: string
  /** Included file count (directories are not counted). */
  file_count: number
  omitted: ExportOmission[]
}

export function classifyExportPaths(
  paths: string[],
  canReadPath: (path: string) => boolean,
): { included: string[]; omitted: ExportOmission[] } {
  const included: string[] = []
  const omitted: ExportOmission[] = []
  for (const path of paths) {
    if (canReadPath(path)) included.push(path)
    else omitted.push({ path, reason: 'authz' })
  }
  return { included, omitted }
}

export function buildExportManifest(input: {
  pin: string
  root: string
  included: string[]
  omitted: ExportOmission[]
}): ExportManifest {
  return {
    format: EXPORT_MANIFEST_FORMAT,
    pin: input.pin,
    root: input.root,
    file_count: input.included.length,
    omitted: input.omitted.map((o) => ({ ...o })),
  }
}

/** Compact header value for `x-mice-export-manifest`. */
export function encodeExportManifestHeader(manifest: ExportManifest): string {
  return Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64url')
}

/** SHA-256 hex of the canonical completeness manifest (#180 audit digest). */
export function digestExportManifest(manifest: ExportManifest): string {
  const ordered = {
    format: manifest.format,
    pin: manifest.pin,
    root: manifest.root,
    file_count: manifest.file_count,
    omitted: manifest.omitted,
  }
  return createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex')
}

export function decodeExportManifestHeader(value: string): ExportManifest {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as ExportManifest
}

/** Path after `/export/download/{pin}/…` (no leading slash). */
export function exportRootFromPinnedPath(pathname: string): string {
  const i = pathname.indexOf(EXPORT_DOWNLOAD)
  if (i < 0) return ''
  const rest = pathname.slice(i + EXPORT_DOWNLOAD.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return ''
  return decodeURIComponent(rest.slice(slash + 1)).replace(/^\/+|\/+$/g, '')
}

type DirEntry = { name: string; isDir: boolean; size?: number }

export type ExportDirListing = {
  entries: DirEntry[]
  /** Oxen recursive byte size for the listed directory, when reported. */
  dirSize: number | null
}

/**
 * Recursively list file paths under `root` at a Pin via oxen `/dir/`.
 * Also returns a byte estimate (prefer oxen dir.size on the root listing).
 */
export async function listExportFilePaths(input: {
  namespace: string
  repo: string
  pin: string
  root: string
  listDir: (path: string) => Promise<ExportDirListing>
}): Promise<{ paths: string[]; bytesEstimate: number }> {
  const files: string[] = []
  let bytesEstimate = 0
  let rootSizeKnown = false
  let isRoot = true
  const queue: string[] = [input.root.replace(/^\/+|\/+$/g, '')]

  while (queue.length > 0) {
    const dir = queue.shift()!
    const listing = await input.listDir(dir)
    if (isRoot) {
      isRoot = false
      if (typeof listing.dirSize === 'number' && listing.dirSize >= 0) {
        bytesEstimate = listing.dirSize
        rootSizeKnown = true
      }
    }
    for (const entry of listing.entries) {
      if (!entry.name) continue
      const child = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDir) queue.push(child)
      else {
        files.push(child)
        if (!rootSizeKnown && typeof entry.size === 'number' && entry.size > 0) {
          bytesEstimate += entry.size
        }
      }
    }
  }
  return { paths: files, bytesEstimate }
}

/** Test-only path gate; production leaves this null (allow-all). */
let exportPathGate: ((path: string) => boolean) | null = null

/** Swap the export path ACL gate (tests); restores the previous gate. */
export function setExportPathGate(next: ((path: string) => boolean) | null): () => void {
  const prev = exportPathGate
  exportPathGate = next
  return () => {
    exportPathGate = prev
  }
}

export function currentExportPathGate(): (path: string) => boolean {
  return exportPathGate ?? (() => true)
}

/**
 * Build the completeness manifest for an export at a frozen Pin.
 * `canReadPath` defaults to the test gate or allow-all until path-level ACL exists.
 */
export async function resolveExportManifest(input: {
  namespace: string
  repo: string
  pin: string
  root: string
  listDir: (path: string) => Promise<ExportDirListing>
  canReadPath?: (path: string) => boolean
}): Promise<{ manifest: ExportManifest; bytesEstimate: number }> {
  const { paths, bytesEstimate } = await listExportFilePaths(input)
  const canRead = input.canReadPath ?? currentExportPathGate()
  const { included, omitted } = classifyExportPaths(paths, canRead)
  return {
    manifest: buildExportManifest({
      pin: input.pin,
      root: input.root,
      included,
      omitted,
    }),
    bytesEstimate,
  }
}

/** Oxen `/dir/{pin}/…` listing helper used by the proxy (page-merged). */
export async function listOxenExportDir(input: {
  upstreamBase: string
  namespace: string
  repo: string
  pin: string
  path: string
  fetchImpl: typeof fetch
}): Promise<ExportDirListing> {
  const enc = encodeURIComponent
  const resource = [...input.pin.split('/'), ...input.path.split('/')]
    .filter(Boolean)
    .map(enc)
    .join('/')
  const entries: DirEntry[] = []
  let dirSize: number | null = null
  for (let page = 1; ; page += 1) {
    const url =
      `${input.upstreamBase.replace(/\/$/, '')}/api/repos/${enc(input.namespace)}/${enc(input.repo)}` +
      `/dir/${resource}?page=${page}&page_size=1000`
    const res = await input.fetchImpl(url)
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(`oxen dir list failed (${res.status})`)
    }
    const body = (await res.json()) as {
      dir?: { size?: number }
      entries?: Array<{ filename?: string; is_dir?: boolean; size?: number }>
      total_pages?: number
    }
    if (page === 1 && typeof body.dir?.size === 'number') dirSize = body.dir.size
    for (const e of body.entries ?? []) {
      entries.push({
        name: e.filename ?? '',
        isDir: !!e.is_dir,
        ...(typeof e.size === 'number' ? { size: e.size } : {}),
      })
    }
    if (page >= (body.total_pages ?? 1)) break
  }
  return { entries, dirSize }
}
