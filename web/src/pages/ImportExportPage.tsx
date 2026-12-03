import { ArchiveRestore as ActionArchiveRestore, Download as ActionDownload, Import as ActionImport, Pencil as ActionPencil, Upload as ActionUpload } from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { Breadcrumbs, repoCrumbs } from '../components/Breadcrumbs'
import { RepoDirPicker } from '../components/RepoDirPicker'
import { useAsync } from '../hooks/useAsync'
import { fetchRepoPermissions } from '../lib/authzApi'
import { resolveImportDestination } from '../lib/importDestination'
import {
  downloadVersionsTarball,
  exportZip,
  formatExportInfo,
  listBranches,
  triggerDownload,
  uploadFile,
  uploadLargeFileToBranch,
  UPLOAD_LARGE_THRESHOLD,
  uploadZipArchive,
} from '../lib/oxen/api'
import { joinPath } from '../lib/oxen/paths'
import { OxenApiError } from '../lib/oxen/types'
import { fetchValidatedBranches } from '../lib/validatedBranches'

export function ImportExportPage() {
  const { namespace = '', repo = '' } = useParams()
  const [params] = useSearchParams()
  const base = `/n/${encodeURIComponent(namespace)}/r/${encodeURIComponent(repo)}`
  const branches = useAsync(
    (signal) => listBranches(namespace, repo, signal),
    [namespace, repo],
  )
  const validated = useAsync(
    (signal) => fetchValidatedBranches(namespace, repo, signal),
    [namespace, repo],
  )
  const repoPerms = useAsync(
    (signal) => fetchRepoPermissions(namespace, repo, signal),
    [namespace, repo],
  )
  const canExport =
    repoPerms.kind === 'ok' && repoPerms.data.exportArchive === true
  const canWrite =
    repoPerms.kind === 'ok' && repoPerms.data.contentsWrite === true

  const [tab, setTab] = useState<'export' | 'import'>('export')

  useEffect(() => {
    if (repoPerms.kind !== 'ok') return
    if (tab === 'export' && !canExport && canWrite) setTab('import')
    if (tab === 'import' && !canWrite && canExport) setTab('export')
  }, [repoPerms.kind, canExport, canWrite, tab])

  const [exportBranch, setExportBranch] = useState(params.get('branch') || 'main')
  const [importBranch, setImportBranch] = useState(params.get('branch') || '')
  const [exportPath, setExportPath] = useState(params.get('path') || '')
  const [zipDir, setZipDir] = useState('')
  const [hashList, setHashList] = useState('')
  const [editMessage, setEditMessage] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [exportProgress, setExportProgress] = useState<{
    bytesDone: number
    bytesTotal: number | null
    status: string
  } | null>(null)

  const allBranchNames =
    branches.kind === 'ok' ? branches.data.branches.map((b) => b.name) : []
  const validatedNames =
    validated.kind === 'ok' ? validated.data.validatedBranches : []

  const importDestination = useMemo(
    () =>
      resolveImportDestination({
        requested: importBranch || params.get('branch'),
        allBranches: allBranchNames,
        validatedBranches: validatedNames,
      }),
    [importBranch, params, allBranchNames, validatedNames],
  )

  // Snap import branch onto a writable tip once branch lists load (#173).
  useEffect(() => {
    if (branches.kind !== 'ok' || validated.kind !== 'ok') return
    if (importDestination.kind === 'writable') {
      if (importBranch !== importDestination.branch) {
        setImportBranch(importDestination.branch)
      }
    }
  }, [branches.kind, validated.kind, importDestination, importBranch])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      await action()
    } catch (err) {
      setError(
        err instanceof OxenApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Action failed',
      )
    } finally {
      setBusy(false)
    }
  }

  function commitMsg(fallback: string) {
    return message.trim() || fallback
  }

  function onExport(e: FormEvent) {
    e.preventDefault()
    void run(async () => {
      setExportProgress({ bytesDone: 0, bytesTotal: null, status: 'queued' })
      const shortHint = exportPath.trim()
        ? `${repo}-${exportPath.trim().replace(/\//g, '-')}`
        : repo
      const { pin, fromBranch, manifest } = await exportZip(
        namespace,
        repo,
        exportBranch,
        exportPath.trim(),
        {
          filename: `${shortHint}.zip`,
          onProgress: (p) =>
            setExportProgress({
              bytesDone: p.bytesDone,
              bytesTotal: p.bytesTotal,
              status: p.status,
            }),
        },
      )
      const shortPin = pin.length > 12 ? `${pin.slice(0, 12)}` : pin
      const name = exportPath.trim()
        ? `${repo}-${exportPath.trim().replace(/\//g, '-')}-${shortPin}.zip`
        : `${repo}-${shortPin}.zip`
      setExportProgress(null)
      setInfo(formatExportInfo(name, pin, fromBranch, manifest))
    })
  }

  function onZipUpload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (importDestination.kind !== 'writable' || !importDestination.branch) {
      setError(
        'Imports cannot land on a validated branch. Create a working branch first, then open a merge request.',
      )
      return
    }
    const landBranch = importDestination.branch
    const form = e.currentTarget
    const input = form.elements.namedItem('file') as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    const submitter = (e.nativeEvent as SubmitEvent).submitter as
      | HTMLButtonElement
      | null
    const mode = submitter?.value === 'upload' ? 'upload' : 'unpack'
    const destRoot = zipDir.trim()
    void run(async () => {
      if (mode === 'upload') {
        const dest = joinPath(destRoot, file.name)
        const message = commitMsg(`Add ${file.name}`)
        if (file.size >= UPLOAD_LARGE_THRESHOLD) {
          await uploadLargeFileToBranch(namespace, repo, landBranch, file, {
            dstDir: destRoot,
            message,
          })
        } else {
          await uploadFile(namespace, repo, landBranch, dest, file, message)
        }
        setInfo(`Uploaded ${file.name} → ${dest || file.name} on ${landBranch}`)
      } else {
        const res = await uploadZipArchive(
          namespace,
          repo,
          landBranch,
          destRoot,
          file,
          commitMsg(`Unpack ${file.name}`),
        )
        setInfo(
          `Zip unpacked on ${landBranch} → commit ${res.commit.id.slice(0, 8)}`,
        )
      }
      form.reset()
    })
  }

  function onHashDownload(e: FormEvent) {
    e.preventDefault()
    const hashes = hashList
      .split(/[\s,]+/)
      .map((h) => h.trim())
      .filter(Boolean)
    void run(async () => {
      const blob = await downloadVersionsTarball(namespace, repo, hashes)
      triggerDownload(blob, `${repo}-versions.tgz`)
      setInfo(`Downloaded tarball for ${hashes.length} hash(es).`)
    })
  }

  const messageField = editMessage ? (
    <label>
      Commit message
      <input
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        placeholder="Auto-generated if empty"
      />
    </label>
  ) : (
    <p className="muted small">
      Commit message will be auto-generated.{' '}
      <button
        type="button"
        className="linkish"
        onClick={() => setEditMessage(true)}
      >
        <ActionPencil size={14} aria-hidden="true" className="button-label-icon" />Edit message
      </button>
    </p>
  )

  const importBlocked = importDestination.kind === 'only_validated'
  const listsReady = branches.kind === 'ok' && validated.kind === 'ok'

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <Breadcrumbs
            items={repoCrumbs(namespace, repo, { label: 'Import / Export' })}
          />
          <h1>Import / Export</h1>
          <p className="lede">
            Export a zip or import a zip archive. Everyday single-file upload
            stays on Files. Imports land on a non-validated branch.
          </p>
        </div>
      </div>

      <div className="tab-bar" role="tablist">
        {canExport ? (
          <button
            type="button"
            role="tab"
            className={tab === 'export' ? 'active' : ''}
            aria-selected={tab === 'export'}
            onClick={() => setTab('export')}
          >
            <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />Export
          </button>
        ) : null}
        {canWrite ? (
          <button
            type="button"
            role="tab"
            className={tab === 'import' ? 'active' : ''}
            aria-selected={tab === 'import'}
            onClick={() => setTab('import')}
          >
            <ActionImport size={14} aria-hidden="true" className="button-label-icon" />Import
          </button>
        ) : null}
      </div>

      {repoPerms.kind === 'ok' && !canExport && !canWrite ? (
        <p className="muted">
          You do not have permission to export or import in this repository.
        </p>
      ) : null}

      {tab === 'export' && canExport && (
        <>
          <section className="panel">
            <h2 className="section-label">Export zip</h2>
            <form className="form" onSubmit={onExport}>
              <label className="branch-pick" data-testid="export-branch-pick">
                Branch
                <select
                  value={exportBranch}
                  onChange={(e) => setExportBranch(e.target.value)}
                >
                  {branches.kind === 'ok' ? (
                    branches.data.branches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                      </option>
                    ))
                  ) : (
                    <option value={exportBranch}>{exportBranch}</option>
                  )}
                </select>
              </label>
              <RepoDirPicker
                namespace={namespace}
                repo={repo}
                branch={exportBranch}
                value={exportPath}
                onChange={setExportPath}
                placeholder="data"
                mode="export"
                disabled={busy}
              />
              <button className="btn" type="submit" disabled={busy}>
                <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />Download zip
              </button>
              {exportProgress ? (
                <div className="muted small" data-testid="export-prepare-progress">
                  Preparing export… {exportProgress.status}
                  {exportProgress.bytesTotal != null && exportProgress.bytesTotal > 0
                    ? ` (${Math.min(100, Math.round((100 * exportProgress.bytesDone) / exportProgress.bytesTotal))}%)`
                    : exportProgress.bytesDone > 0
                      ? ` (${exportProgress.bytesDone} bytes)`
                      : ''}
                  <div
                    role="progressbar"
                    aria-valuenow={
                      exportProgress.bytesTotal && exportProgress.bytesTotal > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (100 * exportProgress.bytesDone) / exportProgress.bytesTotal,
                            ),
                          )
                        : undefined
                    }
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Export prepare progress"
                  />
                </div>
              ) : null}
            </form>
          </section>

          <details className="panel">
            <summary className="section-label" style={{ cursor: 'pointer' }}>
              Advanced · Download by content hash
            </summary>
            <p className="muted">
              Uses live <code>QUERY /versions</code> (gzip line-delimited
              hashes).
            </p>
            <form className="form" onSubmit={onHashDownload}>
              <label>
                Hashes (one per line)
                <textarea
                  rows={4}
                  value={hashList}
                  onChange={(e) => setHashList(e.target.value)}
                  placeholder="c0786d904914f6ea39ea8e7881dd751d"
                  className="mono"
                  required
                />
              </label>
              <button className="btn" type="submit" disabled={busy}>
                <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />Download .tgz
              </button>
            </form>
          </details>
        </>
      )}

      {tab === 'import' && canWrite && (
        <>
          {listsReady && importBlocked ? (
            <section
              className="panel"
              data-testid="import-only-validated-steer"
            >
              <h2 className="section-label">No writable branch</h2>
              <p className="muted">
                Every tip in this repository is validated, so imports cannot
                land here. Create a working branch, upload onto it, then open a
                merge request for an Approver to sign into a validated tip.
              </p>
              <div className="btn-row">
                <Link className="btn" to={`${base}/branches`}>
                  Branches
                </Link>
                <Link className="btn ghost" to={`${base}/merge-requests`}>
                  Merge requests
                </Link>
              </div>
            </section>
          ) : (
            <section className="panel">
              <h2 className="section-label">Upload zip archive</h2>
              <p className="muted small">
                Upload keeps the zip as a file; Unpack expands it onto a
                non-validated branch. Reach validated tips through a signed
                merge request.
              </p>
              <form className="form" onSubmit={onZipUpload}>
                <label
                  className="branch-pick"
                  data-testid="import-branch-pick"
                >
                  Branch
                  <select
                    value={
                      importDestination.kind === 'writable'
                        ? importDestination.branch
                        : importBranch
                    }
                    onChange={(e) => setImportBranch(e.target.value)}
                    disabled={!listsReady || busy}
                    required
                  >
                    {importDestination.kind === 'writable' ? (
                      importDestination.writableBranches.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))
                    ) : (
                      <option value="">Loading branches…</option>
                    )}
                  </select>
                </label>
                <label>
                  Zip file
                  <input
                    name="file"
                    type="file"
                    accept=".zip,application/zip"
                    required
                    disabled={importBlocked || busy}
                  />
                </label>
                <RepoDirPicker
                  namespace={namespace}
                  repo={repo}
                  branch={
                    importDestination.kind === 'writable'
                      ? importDestination.branch
                      : exportBranch
                  }
                  value={zipDir}
                  onChange={setZipDir}
                  label="Destination directory"
                  placeholder="data"
                  mode="import"
                  disabled={busy || importBlocked || !listsReady}
                />
                {messageField}
                <div className="btn-row">
                  <button
                    className="btn ghost"
                    type="submit"
                    name="mode"
                    value="upload"
                    disabled={busy || importBlocked || !listsReady}
                  >
                    <ActionUpload size={14} aria-hidden="true" className="button-label-icon" />
                    {busy ? 'Working…' : 'Upload'}
                  </button>
                  <button
                    className="btn"
                    type="submit"
                    name="mode"
                    value="unpack"
                    disabled={busy || importBlocked || !listsReady}
                  >
                    <ActionArchiveRestore size={14} aria-hidden="true" className="button-label-icon" />
                    {busy ? 'Working…' : 'Unpack'}
                  </button>
                </div>
              </form>
            </section>
          )}
        </>
      )}

      {info && <p className="flash flash-success" role="status">{info}</p>}
      {error && <p className="flash flash-error" role="status">{error}</p>}
    </main>
  )
}
