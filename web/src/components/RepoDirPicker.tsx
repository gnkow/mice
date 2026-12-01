import {
  ChevronLeft as ActionChevronLeft,
  ChevronRight as ActionChevronRight,
  Folder as ActionFolder,
  FolderOpen as ActionFolderOpen,
} from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { listDirectory } from '../lib/oxen/api'
import { joinPath, parentPath } from '../lib/oxen/paths'
import { OxenApiError } from '../lib/oxen/types'

type Props = {
  namespace: string
  repo: string
  branch: string
  /** Selected export/import path ('' = whole branch). */
  value: string
  onChange: (path: string) => void
  disabled?: boolean
  /** Hint shown on the path field when empty. */
  placeholder?: string
  label?: string
  /** Wording for empty state and footer. */
  mode?: 'export' | 'import' | 'upload'
}

/**
 * Browse-and-pick a repository directory for export/import destinations.
 * Keeps a typed path field; the folder list is the primary selector.
 */
export function RepoDirPicker({
  namespace,
  repo,
  branch,
  value,
  onChange,
  disabled,
  placeholder = 'data',
  label = 'Path (empty = whole branch)',
  mode = 'export',
}: Props) {
  const pathId = useId()
  const listId = useId()
  /** Directory currently listed (may differ from `value` while browsing). */
  const [browsePath, setBrowsePath] = useState(value.trim())
  const [folders, setFolders] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setBrowsePath(value.trim())
  }, [value])

  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    setError(null)
    void listDirectory(namespace, repo, branch, browsePath, ac.signal)
      .then((res) => {
        const names = (res.entries ?? [])
          .filter((e) => e.is_dir)
          .map((e) => e.filename)
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b))
        setFolders(names)
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return
        setFolders([])
        setError(
          err instanceof OxenApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Could not list directories',
        )
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => ac.abort()
  }, [namespace, repo, branch, browsePath])

  function selectPath(path: string) {
    onChange(path)
    setBrowsePath(path)
  }

  function enterFolder(name: string) {
    const next = joinPath(browsePath, name)
    setBrowsePath(next)
    onChange(next)
  }

  function goParent() {
    const parent = parentPath(browsePath)
    setBrowsePath(parent)
    onChange(parent)
  }

  const crumbs = browsePath ? browsePath.split('/').filter(Boolean) : []
  const atRoot = !browsePath
  const selectedLabel = value.trim() || 'Whole branch'
  const readyVerb =
    mode === 'import' ? 'import' : mode === 'upload' ? 'upload' : 'export'
  const footerVerb =
    mode === 'import'
      ? 'Importing into'
      : mode === 'upload'
        ? 'Uploading to'
        : 'Exporting'

  return (
    <div className="repo-dir-picker">
      <label htmlFor={pathId}>{label}</label>
      <input
        id={pathId}
        value={value}
        onChange={(e) => {
          const next = e.target.value.replace(/^\/+|\/+$/g, '')
          onChange(next)
          setBrowsePath(next)
        }}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={listId}
      />

      <div className="repo-dir-picker-browser" aria-busy={loading}>
        <div className="repo-dir-picker-toolbar">
          <button
            type="button"
            className="btn ghost small repo-dir-picker-up"
            disabled={disabled || atRoot}
            onClick={goParent}
            aria-label="Go to parent directory"
            title="Up one level"
          >
            <ActionChevronLeft size={16} aria-hidden="true" />
          </button>

          <nav className="repo-dir-picker-crumb" aria-label="Current path">
            <button
              type="button"
              className={atRoot ? 'repo-dir-picker-crumb-part is-current' : 'repo-dir-picker-crumb-part'}
              disabled={disabled || atRoot}
              onClick={() => selectPath('')}
              aria-current={atRoot ? 'location' : undefined}
              title="Branch root"
            >
              /
            </button>
            {crumbs.map((part, i) => {
              const pathTo = crumbs.slice(0, i + 1).join('/')
              const last = i === crumbs.length - 1
              return (
                <span key={pathTo} className="repo-dir-picker-crumb-seg">
                  <button
                    type="button"
                    className={
                      last
                        ? 'repo-dir-picker-crumb-part is-current'
                        : 'repo-dir-picker-crumb-part'
                    }
                    disabled={disabled || last}
                    onClick={() => selectPath(pathTo)}
                    aria-current={last ? 'location' : undefined}
                    title={pathTo}
                  >
                    {part}
                  </button>
                  {!last ? (
                    <span className="repo-dir-picker-crumb-sep" aria-hidden="true">
                      /
                    </span>
                  ) : null}
                </span>
              )
            })}
          </nav>

          {!atRoot ? (
            <button
              type="button"
              className="btn ghost small"
              disabled={disabled}
              onClick={() => selectPath('')}
              title="Select branch root"
              aria-label="Whole branch"
            >
              Root
            </button>
          ) : null}
        </div>

        {error ? <p className="error small repo-dir-picker-status">{error}</p> : null}

        <ul id={listId} className="repo-dir-picker-list" role="listbox" aria-label="Directories">
          {loading && folders.length === 0 ? (
            <li className="repo-dir-picker-empty">
              <p className="muted small">Loading folders…</p>
            </li>
          ) : null}
          {!loading && folders.length === 0 && !error ? (
            <li className="repo-dir-picker-empty">
              <ActionFolderOpen size={20} aria-hidden="true" className="repo-dir-picker-empty-icon" />
              <p className="muted small">
                {atRoot
                  ? 'No folders at the branch root.'
                  : `No folders here — this path is ready to ${readyVerb}.`}
              </p>
            </li>
          ) : null}
          {folders.map((name) => (
            <li key={name}>
              <button
                type="button"
                className="repo-dir-picker-option"
                role="option"
                disabled={disabled}
                onClick={() => enterFolder(name)}
                aria-label={`Open ${name}`}
              >
                <ActionFolder size={15} aria-hidden="true" className="repo-dir-picker-option-icon" />
                <span className="repo-dir-picker-option-name">{name}</span>
                <ActionChevronRight
                  size={14}
                  aria-hidden="true"
                  className="repo-dir-picker-option-chevron"
                />
              </button>
            </li>
          ))}
        </ul>

        <p className="muted small repo-dir-picker-footer" title={selectedLabel}>
          {footerVerb} <code>{selectedLabel}</code>
        </p>
      </div>
    </div>
  )
}
