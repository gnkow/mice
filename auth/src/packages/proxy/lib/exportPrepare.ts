/**
 * Orchestrate prepare → disk for archive exports (#182).
 */

import type { SessionUser } from '../../authentication/principal.js'
import {
  alertBulkExport,
  appendAudit,
  decideExportAlerts,
  exportAlertThresholds,
  exportAuditDetail,
  recordExportRate,
  type AuditVia,
} from '../../audit/index.js'
import { EMPTY_AUDIT_CHANGE } from '../../audit/change.js'
import { env } from '../../shared/index.js'
import { writePreparedExportToDisk } from './exportArtifactWrite.js'
import {
  digestExportManifest,
  exportRootFromPinnedPath,
  listOxenExportDir,
  resolveExportManifest,
  type ExportManifest,
} from './exportManifest.js'
import { pinExportDownloadPath, resolveExportPin } from './exportPin.js'
import {
  artifactPathsForKey,
  beginPreparedExport,
  findReadyPreparedExport,
  getPreparedExportById,
  preparedExportStoreKey,
  runPreparedExportPrepare,
  updatePreparedExport,
  type PreparedExportRecord,
} from './exportPreparedStore.js'
import { resolveProxiedBranchTip } from './proxyEffects.js'
import { getUpstreamFetch } from './proxyUpstream.js'

export type ExportPrepareResult =
  | { ok: true; record: PreparedExportRecord; manifest: ExportManifest }
  | { ok: false; status: number; body: Record<string, unknown>; headers?: Record<string, string> }

export async function startExportPrepare(input: {
  user: SessionUser
  via: AuditVia
  namespace: string
  repo: string
  listNamespace: string
  listRepo: string
  /** Pathname after display→physical map, before pin rewrite (or download-shaped). */
  upstreamPathTemplate: string
  revision: string | undefined
  auditBase: (status: number) => Record<string, unknown>
}): Promise<ExportPrepareResult> {
  const resolved = await resolveExportPin({
    revision: input.revision,
    resolveBranchTip: (branch) =>
      resolveProxiedBranchTip(input.namespace, input.repo, branch),
  })
  if (!resolved.ok) {
    return {
      ok: false,
      status: 400,
      body: {
        status: 'error',
        status_message: 'bad_request',
        error: { detail: resolved.error, code: 'export_pin_unresolved' },
      },
    }
  }

  const pinned = pinExportDownloadPath(input.upstreamPathTemplate, resolved.pin)
  if (!pinned) {
    return {
      ok: false,
      status: 400,
      body: {
        status: 'error',
        status_message: 'bad_request',
        error: { detail: 'Export path could not be pinned', code: 'export_pin_path' },
      },
    }
  }

  const root = exportRootFromPinnedPath(pinned)
  let manifest: ExportManifest
  let bytesEstimate = 0
  try {
    const resolvedManifest = await resolveExportManifest({
      namespace: input.listNamespace,
      repo: input.listRepo,
      pin: resolved.pin,
      root,
      listDir: (path) =>
        listOxenExportDir({
          upstreamBase: env.oxenUpstream,
          namespace: input.listNamespace,
          repo: input.listRepo,
          pin: resolved.pin,
          path,
          fetchImpl: getUpstreamFetch(),
        }),
    })
    manifest = resolvedManifest.manifest
    bytesEstimate = resolvedManifest.bytesEstimate
  } catch {
    return {
      ok: false,
      status: 503,
      body: {
        status: 'error',
        status_message: 'unavailable',
        error: {
          detail: 'Could not list export paths for the completeness manifest',
          code: 'export_manifest_unavailable',
        },
      },
    }
  }

  if (manifest.omitted.length > 0) {
    return {
      ok: false,
      status: 409,
      body: {
        status: 'error',
        status_message: 'conflict',
        error: {
          detail:
            'Export omitted paths the caller cannot read; filtered archive requires a prepared artifact',
          code: 'export_omitted_paths',
          manifest,
        },
      },
    }
  }

  const keyInput = {
    namespace: input.namespace,
    repo: input.repo,
    pin: resolved.pin,
    root,
    manifestDigest: digestExportManifest(manifest),
  }
  const key = preparedExportStoreKey(keyInput)
  const ready = findReadyPreparedExport(key)
  if (ready) return { ok: true, record: ready, manifest }

  const record = beginPreparedExport({
    key: keyInput,
    fromBranch: resolved.fromBranch,
    bytesTotal: bytesEstimate > 0 ? bytesEstimate : null,
  })
  const paths = artifactPathsForKey(key)

  void runPreparedExportPrepare(record.id, async () => {
    const upstream = await getUpstreamFetch()(`${env.oxenUpstream}${pinned}`, {
      method: 'GET',
      redirect: 'manual',
    })
    if (!upstream.ok || !upstream.body) {
      throw new Error(`oxen export failed: ${upstream.status}`)
    }
    const cl = upstream.headers.get('content-length')
    if (cl && /^\d+$/.test(cl)) {
      updatePreparedExport(record.id, { bytesTotal: Number(cl) })
    }
    const written = await writePreparedExportToDisk({
      manifest,
      payload: upstream.body,
      destPath: paths.zip,
      partPath: paths.part,
      payloadPath: paths.payload,
      onProgress: (bytesDone) => {
        updatePreparedExport(record.id, { bytesDone })
      },
    })

    const thresholds = exportAlertThresholds()
    const rateHits = recordExportRate({
      actorKey: `${input.user.iss}|${input.user.sub}`,
      at: Date.now(),
      windowMs: thresholds.rateWindowMs,
    })
    const sizeBytes = written.sizeBytes
    const { alertSize, alertRate } = decideExportAlerts({
      sizeBytes,
      rateHits,
      thresholds,
    })
    await appendAudit({
      ...(input.auditBase(200) as Parameters<typeof appendAudit>[0]),
      action: 'export',
      change: EMPTY_AUDIT_CHANGE,
      detail: exportAuditDetail({
        pin: resolved.pin,
        sizeBytes,
        manifestDigest: digestExportManifest(manifest),
        fileCount: manifest.file_count,
        omittedCount: manifest.omitted.length,
        fromBranch: resolved.fromBranch,
        alertSize,
        alertRate,
      }),
    })
    await alertBulkExport({
      namespace: input.namespace,
      repo: input.repo,
      pin: resolved.pin,
      sizeBytes,
      rateHits,
      alertSize,
      alertRate,
    })

    // Mark ready only after audit/alert so pollers do not race past evidence writes.
    updatePreparedExport(record.id, {
      status: 'ready',
      filePath: paths.zip,
      sizeBytes: written.sizeBytes,
      bytesDone: written.payloadBytes,
      bytesTotal: written.payloadBytes,
      error: null,
    })
  }).catch(() => {
    /* failed status recorded */
  })

  return { ok: true, record: getPreparedExportById(record.id) ?? record, manifest }
}

export function preparedExportPublicStatus(rec: PreparedExportRecord) {
  return {
    id: rec.id,
    status: rec.status,
    pin: rec.pin,
    root: rec.root,
    bytes_done: rec.bytesDone,
    bytes_total: rec.bytesTotal,
    size_bytes: rec.sizeBytes,
    error: rec.error,
    download_path:
      rec.status === 'ready'
        ? `/api/repos/${encodeURIComponent(rec.namespace)}/${encodeURIComponent(rec.repo)}/export/download/${rec.pin}${
            rec.root
              ? `/${rec.root
                  .split('/')
                  .map(encodeURIComponent)
                  .join('/')}`
              : ''
          }`
        : null,
    ...(rec.fromBranch ? { from_branch: rec.fromBranch } : {}),
  }
}
