import { ArchiveRestore as ActionArchiveRestore, Download as ActionDownload, Import as ActionImport, Pencil as ActionPencil, Upload as ActionUpload } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { Breadcrumbs, repoCrumbs } from '../components/Breadcrumbs'
import { useAsync } from '../hooks/useAsync'
import {
  downloadVersionsTarball,
  exportZip,
  listBranches,
  triggerDownload,
  uploadFile,
  uploadLargeFileToBranch,
  UPLOAD_LARGE_THRESHOLD,
  uploadZipArchive,
} from '../lib/oxen/api'
import { joinPath } from '../lib/oxen/paths'
import { OxenApiError } from '../lib/oxen/types'

export function ImportExportPage() {
  const { namespace = '', repo = '' } = useParams()
  const [params] = useSearchParams()
  const branches = useAsync(
    (signal) => listBranches(namespace, repo, signal),
    [namespace, repo],
  )

  const [tab, setTab] = useState<'export' | 'import'>('export')
  const [branch, setBranch] = useState(params.get('branch') || 'main')
  const [exportPath, setExportPath] = useState(params.get('path') || '')
  const [zipDir, setZipDir] = useState('')
  const [hashList, setHashList] = useState('')
  const [editMessage, setEditMessage] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)

  const base = `/n/${encodeURIComponent(namespace)}/r/${encodeURIComponent(repo)}`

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
      const blob = await exportZip(namespace, repo, branch, exportPath.trim())
      const name = exportPath.trim()
        ? `${repo}-${exportPath.trim().replace(/\//g, '-')}.zip`
        : `${repo}-${branch}.zip`
      triggerDownload(blob, name)
      setInfo(`Downloaded ${name}`)
    })
  }

  function onZipUpload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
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
          await uploadLargeFileToBranch(namespace, repo, branch, file, {
            dstDir: destRoot,
            message,
          })
        } else {
          await uploadFile(namespace, repo, branch, dest, file, message)
        }
        setInfo(`Uploaded ${file.name} → ${dest || file.name}`)
      } else {
        const res = await uploadZipArchive(
          namespace,
          repo,
          branch,
          destRoot,
          file,
          commitMsg(`Unpack ${file.name}`),
        )
        setInfo(`Zip unpacked → commit ${res.commit.id.slice(0, 8)}`)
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
            stays on Files.
          </p>
        </div>
        <div className="btn-row">
          <Link
            className="btn ghost"
            to={`${base}/tree/${encodeURIComponent(branch)}?manage=upload`}
          >
            <ActionUpload size={14} aria-hidden="true" className="button-label-icon" />Upload
          </Link>
          <label className="branch-pick">
            Branch
            <select value={branch} onChange={(e) => setBranch(e.target.value)}>
              {branches.kind === 'ok' ? (
                branches.data.branches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                  </option>
                ))
              ) : (
                <option value={branch}>{branch}</option>
              )}
            </select>
          </label>
        </div>
      </div>

      <div className="tab-bar" role="tablist">
        <button
          type="button"
          role="tab"
          className={tab === 'export' ? 'active' : ''}
          aria-selected={tab === 'export'}
          onClick={() => setTab('export')}
        >
          <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />Export
        </button>
        <button
          type="button"
          role="tab"
          className={tab === 'import' ? 'active' : ''}
          aria-selected={tab === 'import'}
          onClick={() => setTab('import')}
        >
          <ActionImport size={14} aria-hidden="true" className="button-label-icon" />Import
        </button>
      </div>

      {tab === 'export' && (
        <>
          <section className="panel">
            <h2 className="section-label">Export zip</h2>
            <form className="form" onSubmit={onExport}>
              <label>
                Path (empty = whole branch)
                <input
                  value={exportPath}
                  onChange={(e) => setExportPath(e.target.value)}
                  placeholder="data"
                />
              </label>
              <button className="btn" type="submit" disabled={busy}>
                <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />Download zip
              </button>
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

      {tab === 'import' && (
        <>
          <section className="panel">
            <h2 className="section-label">Upload zip archive</h2>
            <p className="muted small">
              Upload keeps the zip as a file; Unpack expands it onto the branch.
            </p>
            <form className="form" onSubmit={onZipUpload}>
              <label>
                Zip file
                <input
                  name="file"
                  type="file"
                  accept=".zip,application/zip"
                  required
                />
              </label>
              <label>
                Destination directory
                <input
                  value={zipDir}
                  onChange={(e) => setZipDir(e.target.value)}
                  placeholder="empty = branch root"
                />
              </label>
              {messageField}
              <div className="btn-row">
                <button
                  className="btn ghost"
                  type="submit"
                  name="mode"
                  value="upload"
                  disabled={busy}
                >
                  <ActionUpload size={14} aria-hidden="true" className="button-label-icon" />
                  {busy ? 'Working…' : 'Upload'}
                </button>
                <button
                  className="btn"
                  type="submit"
                  name="mode"
                  value="unpack"
                  disabled={busy}
                >
                  <ActionArchiveRestore size={14} aria-hidden="true" className="button-label-icon" />
                  {busy ? 'Working…' : 'Unpack'}
                </button>
              </div>
            </form>
          </section>
        </>
      )}

      {info && <p className="flash flash-success" role="status">{info}</p>}
      {error && <p className="flash flash-error" role="status">{error}</p>}
    </main>
  )
}
