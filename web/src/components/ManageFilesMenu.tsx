import { ArchiveRestore as ActionArchiveRestore, Download as ActionDownload, Files as ActionFiles, FolderPlus as ActionFolderPlus, Import as ActionImport, Play as ActionResume, Plus as ActionPlus, Square as ActionStop, Upload as ActionUpload, X as ActionX } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  cancelChunkedUpload,
  createFolder,
  createWorkspace,
  deleteWorkspace,
  exportZip,
  formatExportInfo,
  getFileMetadata,
  mergeWorkspace,
  uploadFile,
  uploadLargeFile,
  uploadLargeFileToBranch,
  UPLOAD_LARGE_THRESHOLD,
  uploadZipArchive,
  type LargeUploadProgress,
} from '../lib/oxen/api'
import { formatBytes } from '../lib/oxen/client'
import { hashFileForUpload } from '../lib/oxen/hash'
import {
  initialLargeUploadProgress,
  largeUploadPercent,
  largeUploadStatusText,
  shouldResetUploadModalFields,
} from '../lib/oxen/largeUploadProgress'
import { joinPath } from '../lib/oxen/paths'
import { OxenApiError } from '../lib/oxen/types'
import {
  canResumeUpload,
  formatUploadErrorMessage,
  isUploadAbortError,
  sameOxenContentHash,
  settleUploadAbort,
  shouldApplyUploadProgress,
  shouldServerCancelUpload,
} from '../lib/oxen/uploadControl'
import { withTimeout } from '../lib/oxen/withTimeout'
import { Modal } from './Modal'
import { RepoDirPicker } from './RepoDirPicker'

/** Workspace create should be quick; a hung proxy must not freeze the bar at 0%. */
const WORKSPACE_CREATE_TIMEOUT_MS = 30_000

type ModalKind = 'upload' | 'import' | 'export' | 'folder' | null

type Props = {
  namespace: string
  repo: string
  branch: string
  path: string
  /** Tip-changing ops (upload / folder / import). Default true for back-compat. */
  canWrite?: boolean
  /** Bulk archive download (`export` action). Default true for back-compat. */
  canExport?: boolean
  onDone?: () => void
}

export function ManageFilesMenu({
  namespace,
  repo,
  branch,
  path,
  canWrite = true,
  canExport = true,
  onDone,
}: Props) {
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const pendingDest = useRef<string | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  /** Distinguishes Stop (pause + keep modal) from Cancel (abort + close). */
  const uploadAbortIntentRef = useRef<'stop' | 'cancel' | null>(null)
  /** Sync mirror of uploadPaused so abort catch sees Stop before React re-renders. */
  const uploadPausedRef = useRef(false)
  /**
   * Bumped on every Upload/Resume start so a Stop'd task's late catch cannot
   * treat a cleared intent as Cancel and close the modal over the new run.
   */
  const uploadGenerationRef = useRef(0)
  /** Files retained across Stop — disabled inputs can drop FileList on submit. */
  const uploadFilesRef = useRef<File[]>([])
  /** True while an upload async body is running — blocks modal-init from wiping progress. */
  const uploadInFlightRef = useRef(false)
  /** Version ids with an open create Intent — Cancel tells the BFF to close them (#189). */
  const openChunkedUploadIdsRef = useRef<Set<string>>(new Set())
  const uploadFormRef = useRef<HTMLFormElement | null>(null)
  const prevUploadModalRef = useRef<ModalKind>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const [modal, setModal] = useState<ModalKind>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)

  // Upload (size-aware)
  const [uploadMessage, setUploadMessage] = useState('')
  const [dstDir, setDstDir] = useState(path)
  const [progress, setProgress] = useState<LargeUploadProgress | null>(null)
  const [currentFile, setCurrentFile] = useState<string | null>(null)
  /** True after Stop: modal stays open so the operator can Resume from checkpoint. */
  const [uploadPaused, setUploadPaused] = useState(false)
  /** Stop clicked; Resume stays hidden until in-flight work settles. */
  const [uploadStopping, setUploadStopping] = useState(false)
  const uploadStoppingRef = useRef(false)

  // Create folder
  const [folderName, setFolderName] = useState('')
  const [folderMessage, setFolderMessage] = useState('')

  // Import (zip only — URL import disabled until SSRF controls exist)
  const [zipDir, setZipDir] = useState(path)
  const [importMessage, setImportMessage] = useState('')

  // Export
  const [exportPath, setExportPath] = useState(path)

  useEffect(() => {
    const manage = searchParams.get('manage')
    if (
      manage !== 'upload' &&
      manage !== 'import' &&
      manage !== 'export' &&
      manage !== 'folder'
    ) {
      return
    }
    pendingDest.current = searchParams.get('path')
    setModal(manage)
    const next = new URLSearchParams(searchParams)
    next.delete('manage')
    next.delete('path')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  useEffect(() => {
    if (!modal) {
      prevUploadModalRef.current = null
      return
    }
    // Only reset form fields when the modal newly opens — never mid-upload when
    // `path` churns or the effect re-fires, or progress/currentFile vanish while busy.
    const opened = prevUploadModalRef.current !== modal
    prevUploadModalRef.current = modal
    if (
      !shouldResetUploadModalFields({
        modalNewlyOpened: opened,
        uploadInFlight: uploadInFlightRef.current,
      })
    ) {
      return
    }
    const dest = pendingDest.current ?? path
    pendingDest.current = null
    setError(null)
    setInfo(null)
    setProgress(null)
    setCurrentFile(null)
    setUploadPaused(false)
    uploadPausedRef.current = false
    setUploadStopping(false)
    uploadStoppingRef.current = false
    uploadAbortIntentRef.current = null
    uploadFilesRef.current = []
    setExportPath(dest)
    setZipDir(dest)
    setDstDir(dest)
    setFolderName('')
    if (detailsRef.current) detailsRef.current.open = false
  }, [modal, path])

  function open(kind: ModalKind) {
    setModal(kind)
  }

  function close() {
    if (busy) return
    setModal(null)
  }

  function isAbortError(err: unknown): boolean {
    return isUploadAbortError(err)
  }

  function stopRequested(): boolean {
    return uploadStoppingRef.current || uploadPausedRef.current
  }

  /** Best-effort BFF cancel for open chunked uploads (#189). */
  function notifyServerCancelUploads() {
    const ids = [...openChunkedUploadIdsRef.current]
    openChunkedUploadIdsRef.current.clear()
    for (const uploadId of ids) {
      void cancelChunkedUpload(namespace, repo, uploadId).catch(() => undefined)
    }
  }

  /** Cancel: abort in-flight work (if any) and close. Stop keeps the modal for Resume. */
  function closeUpload() {
    if (busy || uploadPausedRef.current || uploadStoppingRef.current) {
      uploadAbortIntentRef.current = 'cancel'
      uploadPausedRef.current = false
      uploadStoppingRef.current = false
      setUploadStopping(false)
      notifyServerCancelUploads()
      uploadAbortRef.current?.abort()
      // Force UI unstick even if a hung fetch ignores AbortSignal.
      uploadAbortRef.current = null
      uploadInFlightRef.current = false
      uploadFilesRef.current = []
      setBusy(false)
      setUploadPaused(false)
      setProgress(null)
      setCurrentFile(null)
      setInfo(null)
      setError(null)
      setModal(null)
      return
    }
    setUploadPaused(false)
    uploadPausedRef.current = false
    setUploadStopping(false)
    uploadStoppingRef.current = false
    uploadFilesRef.current = []
    setProgress(null)
    setCurrentFile(null)
    setInfo(null)
    setModal(null)
  }

  function stopUpload() {
    if (!busy || uploadStoppingRef.current) return
    // Pause markers BEFORE abort so the catch cannot race into Cancel.
    // Keep busy=true until the task settles — Resume while a chunk PUT is
    // still running starts a second upload on top of the first.
    uploadAbortIntentRef.current = 'stop'
    uploadPausedRef.current = true
    uploadStoppingRef.current = true
    setUploadStopping(true)
    setInfo('Stopping upload…')
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      await action()
      onDone?.()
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

  function onUpload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    // While paused, only the explicit Resume button may restart — Enter in the
    // commit field (or any implicit form submit) must not auto-resume.
    if (uploadPausedRef.current || uploadStoppingRef.current) return
    const form = e.currentTarget
    beginUpload(form)
  }

  function onResumeClick() {
    if (
      !canResumeUpload({
        busy,
        stopping: uploadStopping,
        paused: uploadPaused,
      })
    ) {
      return
    }
    beginUpload(uploadFormRef.current)
  }

  function beginUpload(form: HTMLFormElement | null) {
    const input = form?.elements.namedItem('file') as HTMLInputElement | null
    const picked = input?.files ? Array.from(input.files) : []
    if (picked.length > 0) uploadFilesRef.current = picked
    const files = uploadFilesRef.current
    if (files.length === 0) return
    const destRoot = dstDir.trim() || path
    const small = files.filter((f) => f.size < UPLOAD_LARGE_THRESHOLD)
    const large = files.filter((f) => f.size >= UPLOAD_LARGE_THRESHOLD)
    // Invalidate any Stop'd task before clearing intent — otherwise its catch
    // sees intent=null and closes the modal over this Resume.
    // Refuse Resume while the previous Stop is still winding down.
    if (uploadInFlightRef.current && uploadStoppingRef.current) return
    const taskGen = ++uploadGenerationRef.current
    const ac = new AbortController()
    uploadAbortRef.current = ac
    uploadAbortIntentRef.current = null
    uploadPausedRef.current = false
    uploadStoppingRef.current = false
    uploadInFlightRef.current = true
    setUploadPaused(false)
    setUploadStopping(false)
    setBusy(true)
    setError(null)
    setInfo(null)
    if (large[0]) {
      setCurrentFile(large[0].name)
      // Start on hash — that is the first real work; "Preparing" waits on the network.
      const chunksTotal = Math.max(
        1,
        Math.ceil(large[0].size / UPLOAD_LARGE_THRESHOLD),
      )
      setProgress({
        phase: 'hash',
        bytesSent: 0,
        totalBytes: large[0].size,
        chunksDone: 0,
        chunksTotal,
      })
    } else if (small[0]) {
      setCurrentFile(small[0].name)
      setProgress(null)
    }
    const uploadTask = (async () => {
      const { signal } = ac
      const applyProgress = (p: LargeUploadProgress) => {
        if (
          !shouldApplyUploadProgress({
            aborted: signal.aborted,
            paused: uploadPausedRef.current && !uploadStoppingRef.current,
            stopping: uploadStoppingRef.current,
          })
        ) {
          return
        }
        setProgress(p)
      }
      try {
        // Let React commit Stop + 0% bar before hashing / network.
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        if (signal.aborted) {
          throw new DOMException('Upload aborted', 'AbortError')
        }
        const results: string[] = []

        for (const file of small) {
          setCurrentFile(file.name)
          setProgress(null)
          const dest = joinPath(destRoot, file.name)
          await uploadFile(
            namespace,
            repo,
            branch,
            dest,
            file,
            uploadMessage.trim() || `Add ${file.name}`,
            signal,
          )
          results.push(`${file.name} (${formatBytes(file.size)})`)
        }

        if (large.length > 0) {
          // Hash locally first so the bar moves immediately — do not wait on workspace
          // create (a hung POST previously left the UI at 0% forever).
          const prepared: { file: File; versionId: string; sha256: string }[] = []
          for (const file of large) {
            setCurrentFile(file.name)
            const chunksTotal = Math.max(
              1,
              Math.ceil(file.size / UPLOAD_LARGE_THRESHOLD),
            )
            applyProgress({
              phase: 'hash',
              bytesSent: 0,
              totalBytes: file.size,
              chunksDone: 0,
              chunksTotal,
            })
            const hashed = await hashFileForUpload(
              file,
              (bytesRead, totalBytes) => {
                applyProgress({
                  phase: 'hash',
                  bytesSent: bytesRead,
                  totalBytes,
                  chunksDone: 0,
                  chunksTotal,
                })
              },
              signal,
            )
            prepared.push({
              file,
              versionId: hashed.versionId,
              sha256: hashed.sha256,
            })
          }

          // After hash, skip files whose tip path already has the same content —
          // avoids chunk upload + merge NoChanges (#167 feedback).
          const toUpload: { file: File; versionId: string; sha256: string }[] = []
          const unchanged: string[] = []
          for (const item of prepared) {
            const dest = joinPath(destRoot, item.file.name)
            try {
              const meta = await getFileMetadata(
                namespace,
                repo,
                branch,
                dest,
                signal,
              )
              if (sameOxenContentHash(item.versionId, meta.entry?.hash)) {
                unchanged.push(item.file.name)
                continue
              }
            } catch (err) {
              if (!(err instanceof OxenApiError && err.status === 404)) throw err
            }
            toUpload.push(item)
          }
          for (const name of unchanged) {
            results.push(`${name} (unchanged — already on branch)`)
          }

          if (toUpload.length > 0) {
            setCurrentFile(toUpload[0].file.name)
            applyProgress(
              initialLargeUploadProgress(
                toUpload[0].file.size,
                UPLOAD_LARGE_THRESHOLD,
              ),
            )
            const created = await withTimeout(
              createWorkspace(
                namespace,
                repo,
                branch,
                `mice-upload-${Date.now().toString(36)}`,
                signal,
              ),
              WORKSPACE_CREATE_TIMEOUT_MS,
              'Creating upload workspace timed out. Check the branch exists and try again.',
            )
            const workspaceId = created.workspace.id
            let keepWorkspaceForResume = false
            try {
              for (const { file, versionId, sha256 } of toUpload) {
                setCurrentFile(file.name)
                openChunkedUploadIdsRef.current.add(versionId)
                try {
                  const result = await uploadLargeFile(namespace, repo, file, {
                    dstDir: destRoot,
                    workspaceId,
                    versionId,
                    sha256,
                    onProgress: applyProgress,
                    signal,
                    isStopped: stopRequested,
                  })
                  openChunkedUploadIdsRef.current.delete(versionId)
                  const resumeNote =
                    result.resumedFromOffset && result.resumedFromOffset > 0
                      ? `, resumed from ${formatBytes(result.resumedFromOffset)}`
                      : ''
                  results.push(
                    `${file.name} (chunked, ${formatBytes(file.size)}, ${result.numChunks} chunks${resumeNote})`,
                  )
                } catch (err) {
                  if (!(ac.signal.aborted || isAbortError(err))) {
                    openChunkedUploadIdsRef.current.delete(versionId)
                  }
                  throw err
                }
              }
              applyProgress({
                phase: 'commit',
                bytesSent: toUpload.reduce((n, x) => n + x.file.size, 0),
                totalBytes: toUpload.reduce((n, x) => n + x.file.size, 0),
                chunksDone: 0,
                chunksTotal: 0,
              })
              const names = toUpload.map((x) => x.file.name).join(', ')
              await mergeWorkspace(
                namespace,
                repo,
                workspaceId,
                branch,
                uploadMessage.trim() ||
                  (toUpload.length === 1
                    ? `Add ${toUpload[0].file.name}`
                    : `Add ${names}`),
                signal,
              )
            } catch (err) {
              // On Stop, do not await workspace delete — it blocked Resume.
              if (
                (ac.signal.aborted || isAbortError(err)) &&
                (uploadAbortIntentRef.current === 'stop' ||
                  uploadPausedRef.current)
              ) {
                keepWorkspaceForResume = true
                void deleteWorkspace(namespace, repo, workspaceId).catch(
                  () => undefined,
                )
              }
              throw err
            } finally {
              if (!keepWorkspaceForResume) {
                // Cleanup without the aborted signal so Cancel/error still delete.
                await deleteWorkspace(namespace, repo, workspaceId).catch(
                  () => undefined,
                )
              }
            }
          }
        }

        if (isStaleTask()) return
        // Stop clicked but work finished without seeing AbortSignal — still pause.
        if (signal.aborted || stopRequested()) {
          throw new DOMException('Upload aborted', 'AbortError')
        }
        setCurrentFile(null)
        setProgress(null)
        setUploadPaused(false)
        uploadPausedRef.current = false
        setUploadStopping(false)
        uploadStoppingRef.current = false
        uploadFilesRef.current = []
        setInfo(`Uploaded ${results.length} file(s):\n${results.join('\n')}`)
        form?.reset()
        setModal(null)
        onDone?.()
      } catch (err) {
        if (ac.signal.aborted || stopRequested() || isAbortError(err)) {
          const action = settleUploadAbort({
            taskGen,
            currentGen: uploadGenerationRef.current,
            intent: uploadAbortIntentRef.current,
            alreadyPaused: uploadPausedRef.current,
          })
          if (action === 'ignore') return
          const intent = uploadAbortIntentRef.current
          uploadAbortIntentRef.current = null
          setError(null)
          if (action === 'pause') {
            uploadPausedRef.current = true
            uploadStoppingRef.current = false
            setUploadStopping(false)
            setUploadPaused(true)
            setInfo(
              'Upload stopped. Press Resume to continue from the last checkpoint.',
            )
            return
          }
          if (
            shouldServerCancelUpload(intent, {
              alreadyPaused: uploadPausedRef.current,
            })
          ) {
            notifyServerCancelUploads()
          }
          uploadPausedRef.current = false
          uploadStoppingRef.current = false
          setUploadStopping(false)
          uploadFilesRef.current = []
          setInfo(null)
          setProgress(null)
          setCurrentFile(null)
          setUploadPaused(false)
          setModal(null)
          return
        }
        if (isStaleTask()) return
        uploadStoppingRef.current = false
        setUploadStopping(false)
        setError(formatUploadErrorMessage(err) || 'Action failed')
      } finally {
        if (!isStaleTask()) {
          uploadAbortRef.current = null
          uploadInFlightRef.current = false
          uploadStoppingRef.current = false
          setUploadStopping(false)
          setBusy(false)
        }
      }

      function isStaleTask() {
        return taskGen !== uploadGenerationRef.current
      }
    })()
    void uploadTask
  }

  function onCreateFolder(e: FormEvent) {
    e.preventDefault()
    void run(async () => {
      await createFolder(
        namespace,
        repo,
        branch,
        path,
        folderName,
        folderMessage.trim() || undefined,
      )
      setInfo(`Created folder ${folderName.trim()}`)
      setModal(null)
    })
  }

  function onImportZip(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = e.currentTarget
    const input = form.elements.namedItem('file') as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    const submitter = (e.nativeEvent as SubmitEvent).submitter as
      | HTMLButtonElement
      | null
    const mode = submitter?.value === 'upload' ? 'upload' : 'unpack'
    const destRoot = zipDir.trim() || path
    void run(async () => {
      if (mode === 'upload') {
        const dest = joinPath(destRoot, file.name)
        const message = importMessage.trim() || `Add ${file.name}`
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
          importMessage.trim() || `Unpack ${file.name}`,
        )
        setInfo(`Zip unpacked → commit ${res.commit.id.slice(0, 8)}`)
      }
      form.reset()
      setModal(null)
    })
  }

  function onExport(e: FormEvent) {
    e.preventDefault()
    void run(async () => {
      const shortHint = exportPath.trim()
        ? `${repo}-${exportPath.trim().replace(/\//g, '-')}`
        : repo
      const { pin, fromBranch, manifest } = await exportZip(
        namespace,
        repo,
        branch,
        exportPath.trim(),
        {
          filename: `${shortHint}.zip`,
          onProgress: (p) =>
            setProgress({
              phase: 'chunks',
              bytesSent: p.bytesDone,
              totalBytes: p.bytesTotal ?? Math.max(p.bytesDone, 1),
              chunksDone: 0,
              chunksTotal: 0,
            }),
        },
      )
      const shortPin = pin.length > 12 ? pin.slice(0, 12) : pin
      const name = exportPath.trim()
        ? `${repo}-${exportPath.trim().replace(/\//g, '-')}-${shortPin}.zip`
        : `${repo}-${shortPin}.zip`
      setProgress(null)
      setInfo(formatExportInfo(name, pin, fromBranch, manifest))
      setModal(null)
    })
  }

  const pct = largeUploadPercent(progress)
  const resumeReady = canResumeUpload({
    busy,
    stopping: uploadStopping,
    paused: uploadPaused,
  })
  const statusText =
    busy || uploadPaused || uploadStopping
      ? largeUploadStatusText({
          paused: uploadPaused,
          stopping: uploadStopping,
          fileName: currentFile,
          phase: progress?.phase,
        })
      : null

  return (
    <>
      <details className="manage-files" ref={detailsRef}>
        <summary className="btn ghost"><ActionFiles size={14} aria-hidden="true" className="button-label-icon" />Manage Files</summary>
        <div className="manage-files-menu">
          {canWrite ? (
            <>
              <button type="button" onClick={() => open('upload')}>
                <ActionUpload size={14} aria-hidden="true" className="button-label-icon" />Upload
              </button>
              <button type="button" onClick={() => open('folder')}>
                <ActionFolderPlus size={14} aria-hidden="true" className="button-label-icon" />Create folder
              </button>
              <button type="button" onClick={() => open('import')}>
                <ActionImport size={14} aria-hidden="true" className="button-label-icon" />Import
              </button>
            </>
          ) : null}
          {canExport ? (
            <button type="button" onClick={() => open('export')}>
              <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />Export
            </button>
          ) : null}
        </div>
      </details>

      {modal === 'upload' && (
        <Modal title="Upload" onClose={closeUpload} wide>
          <p className="muted small">
            Files under {formatBytes(UPLOAD_LARGE_THRESHOLD)} use a direct
            commit upload; larger files are chunked, staged, then committed to
            this branch. Interrupted large uploads resume from the last received
            chunk in this browser.
          </p>
          <form
            ref={uploadFormRef}
            className="form manage-files-upload-form"
            onSubmit={onUpload}
          >
            <label>
              File(s)
              <input
                name="file"
                type="file"
                multiple
                required
                disabled={busy || uploadPaused || uploadStopping}
              />
            </label>
            <RepoDirPicker
              namespace={namespace}
              repo={repo}
              branch={branch}
              value={dstDir}
              onChange={setDstDir}
              label="Destination directory"
              placeholder={path || 'data'}
              mode="upload"
              disabled={busy || uploadPaused || uploadStopping}
            />
            <label>
              Commit message
              <input
                value={uploadMessage}
                onChange={(e) => setUploadMessage(e.target.value)}
                placeholder="Add {filename}"
                disabled={busy || uploadPaused || uploadStopping}
              />
            </label>
            {statusText && (
              <p className="muted small" data-testid="upload-status">
                {statusText}
              </p>
            )}
            {(busy || uploadPaused || uploadStopping) && (
              <div className="muted small" data-testid="upload-progress">
                {progress?.phase === 'chunks' && (
                  <p>
                    Chunk {progress.chunksDone}/{progress.chunksTotal}
                  </p>
                )}
                <p>
                  {progress
                    ? `${formatBytes(progress.bytesSent)} / ${formatBytes(progress.totalBytes)} (${pct}%)${
                        progress.phase === 'hash' ? ' hashed' : ''
                      }`
                    : 'Starting…'}
                </p>
                <div
                  className="upload-bar"
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={statusText ?? 'Upload progress'}
                >
                  <div style={{ width: `${pct}%` }} />
                </div>
              </div>
            )}
            <div className="modal-actions btn-row">
              <button type="button" className="btn ghost" onClick={closeUpload}>
                <ActionX size={14} aria-hidden="true" className="button-label-icon" />
                Cancel
              </button>
              {busy && !resumeReady ? (
                uploadStopping ? (
                  <button type="button" className="btn" disabled aria-busy="true">
                    <ActionStop size={14} aria-hidden="true" className="button-label-icon" />
                    Stopping…
                  </button>
                ) : (
                  <button type="button" className="btn" onClick={stopUpload}>
                    <ActionStop size={14} aria-hidden="true" className="button-label-icon" />
                    Stop
                  </button>
                )
              ) : resumeReady ? (
                <button
                  className="btn"
                  type="button"
                  onClick={onResumeClick}
                >
                  <ActionResume size={14} aria-hidden="true" className="button-label-icon" />
                  Resume
                </button>
              ) : (
                <button className="btn" type="submit">
                  <ActionUpload size={14} aria-hidden="true" className="button-label-icon" />
                  Upload
                </button>
              )}
            </div>
          </form>
          {(uploadPaused || uploadStopping) && info && (
            <p className="muted small">{info}</p>
          )}
          {error && <p className="error">{error}</p>}
        </Modal>
      )}

      {modal === 'folder' && (
        <Modal title="Create folder" onClose={close}>
          <p className="muted small">
            Creates <code>{path ? `${path}/` : ''}…/.oxenkeep</code> on branch{' '}
            <code>{branch}</code>.
          </p>
          <form className="form" onSubmit={onCreateFolder}>
            <label>
              Folder name
              <input
                value={folderName}
                onChange={(e) => setFolderName(e.target.value)}
                placeholder="data"
                required
                disabled={busy}
                autoFocus
              />
            </label>
            <label>
              Commit message
              <input
                value={folderMessage}
                onChange={(e) => setFolderMessage(e.target.value)}
                placeholder="Create folder …"
                disabled={busy}
              />
            </label>
            <div className="modal-actions btn-row">
              <button
                type="button"
                className="btn ghost"
                onClick={close}
                disabled={busy}
              >
                <ActionX size={14} aria-hidden="true" className="button-label-icon" />Cancel
              </button>
              <button className="btn" type="submit" disabled={busy}>
                <ActionPlus size={14} aria-hidden="true" className="button-label-icon" />{busy ? 'Creating…' : 'Create'}
              </button>
            </div>
          </form>
          {error && <p className="error">{error}</p>}
        </Modal>
      )}

      {modal === 'import' && (
        <Modal title="Import zip archive" onClose={close} wide>
          <p className="muted small">
            Upload keeps the zip as a file; Unpack expands it onto this branch.
          </p>
          <form className="form" onSubmit={onImportZip}>
            <label>
              Zip file
              <input
                name="file"
                type="file"
                accept=".zip,application/zip"
                required
                disabled={busy}
              />
            </label>
            <RepoDirPicker
              namespace={namespace}
              repo={repo}
              branch={branch}
              value={zipDir}
              onChange={setZipDir}
              label="Destination directory"
              placeholder={path || 'data'}
              mode="import"
              disabled={busy}
            />
            <label>
              Commit message
              <input
                value={importMessage}
                onChange={(e) => setImportMessage(e.target.value)}
                placeholder="Add or unpack archive"
                disabled={busy}
              />
            </label>
            <div className="modal-actions btn-row">
              <button
                type="button"
                className="btn ghost"
                onClick={close}
                disabled={busy}
              >
                <ActionX size={14} aria-hidden="true" className="button-label-icon" />Cancel
              </button>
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
          {error && <p className="error">{error}</p>}
        </Modal>
      )}

      {modal === 'export' && (
        <Modal title="Export" onClose={close}>
          <p className="muted small">
            Download a zip of the current branch (or a subdirectory).
          </p>
          <form className="form" onSubmit={onExport}>
            <RepoDirPicker
              namespace={namespace}
              repo={repo}
              branch={branch}
              value={exportPath}
              onChange={setExportPath}
              placeholder={path || 'data'}
              mode="export"
              disabled={busy}
            />
            <div className="modal-actions btn-row">
              <button
                type="button"
                className="btn ghost"
                onClick={close}
                disabled={busy}
              >
                <ActionX size={14} aria-hidden="true" className="button-label-icon" />Cancel
              </button>
              <button className="btn" type="submit" disabled={busy}>
                <ActionDownload size={14} aria-hidden="true" className="button-label-icon" />{busy ? 'Exporting…' : 'Download zip'}
              </button>
            </div>
          </form>
          {error && <p className="error">{error}</p>}
        </Modal>
      )}

      {!modal && info && <p className="flash flash-success manage-files-toast">{info}</p>}
      {!modal && error && <p className="error manage-files-toast">{error}</p>}
    </>
  )
}
