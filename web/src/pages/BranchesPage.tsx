import { GitBranch as ActionGitBranch, X as ActionX } from 'lucide-react'
import {
  ArrowLeftRight,
  FolderOpen,
  History,
  ShieldCheck as ActionShieldCheck,
  ShieldOff as ActionShieldOff,
  Tags,
  Wrench,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { BranchesSubNav } from '../components/BranchesSubNav'
import { usePrincipalProfiles } from '../components/CommitEmail'
import { UserRef } from '../components/UserRef'
import { CommitSelector } from '../components/CommitSelector'
import { DispositionTable } from '../components/DispositionTable'
import { Modal } from '../components/Modal'
import { StateBlock } from '../components/StateBlock'
import { useAsync } from '../hooks/useAsync'
import { fetchAuthMe } from '../lib/auth'
import { fetchRepoPermissions } from '../lib/authzApi'
import { isCeremonyCancelled } from '../lib/ceremonyCancelled'
import { confirmDelete } from '../lib/confirmDelete'
import {
  coerceDispositionForSigner,
  defaultDispositionMap,
  listUnsetTipCommits,
  type DispositionCommitRow,
  type DispositionMap,
} from '../lib/disposition'
import { resolveDefaultBranch } from '../lib/lastBranch'
import {
  compareCommits,
  createBranch,
  deleteBranch,
  getCommit,
  listBranches,
  updateBranch,
} from '../lib/oxen/api'
import type { Commit } from '../lib/oxen/types'
import { OxenApiError } from '../lib/oxen/types'
import { formatRelativeTime } from '../lib/time'
import { ListToolbar } from '../components/ListToolbar'
import { useListSort, type SortFields } from '../components/SortControl'
import { useFavorites } from '../lib/favorites'
import { FavoriteStar } from '../components/FavoriteStar'
import {
  fetchValidatedBranches,
  markBranchValidated,
  unmarkBranchValidated,
} from '../lib/validatedBranches'

type SourceType = 'branch' | 'commit'

type BranchMeta = {
  commit?: Commit
  ahead: number | null
}

function BranchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path
        fill="currentColor"
        d="M5 3.25a1.75 1.75 0 1 1-1.5 2.8v1.4A2.75 2.75 0 0 0 6.25 10.2h1.9v-.95a1.75 1.75 0 1 1 1.5 0v.95h1.1A2.75 2.75 0 0 0 13.5 7.45V5.95a1.75 1.75 0 1 1 1.5 0v1.5A4.25 4.25 0 0 1 10.75 11.7H9.65v1.05a1.75 1.75 0 1 1-1.5 0V11.7H6.25A4.25 4.25 0 0 1 2 7.45V6.05a1.75 1.75 0 0 1 3-1.8Z"
      />
    </svg>
  )
}

function TrashIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path
        fill="currentColor"
        d="M6.5 1.75a.75.75 0 0 1 .75-.75h1.5a.75.75 0 0 1 .75.75V3h3.25a.75.75 0 0 1 0 1.5H13v8.25A1.75 1.75 0 0 1 11.25 14.5h-6.5A1.75 1.75 0 0 1 3 12.75V4.5h.25A.75.75 0 0 1 3.25 3H6.5V1.75Zm-2 2.75v8.25c0 .138.112.25.25.25h6.5a.25.25 0 0 0 .25-.25V4.5H4.5Zm2 1.75a.75.75 0 0 1 1.5 0v5a.75.75 0 0 1-1.5 0v-5Zm3 0a.75.75 0 0 1 1.5 0v5a.75.75 0 0 1-1.5 0v-5Z"
      />
    </svg>
  )
}

function CopyIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path
        fill="currentColor"
        d="M4.5 2.75A1.75 1.75 0 0 1 6.25 1h5A1.75 1.75 0 0 1 13 2.75v7.5A1.75 1.75 0 0 1 11.25 12H6.25A1.75 1.75 0 0 1 4.5 10.25v-7.5Zm1.5 0v7.5c0 .138.112.25.25.25h5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25h-5a.25.25 0 0 0-.25.25ZM2.75 5a.75.75 0 0 0 0 1.5H3.5v5.25A1.75 1.75 0 0 0 5.25 13.5h5a.75.75 0 0 0 0-1.5h-5a.25.25 0 0 1-.25-.25V6.5h.75A.75.75 0 0 0 6.5 5H2.75Z"
      />
    </svg>
  )
}

export function BranchesPage() {
  const { namespace = '', repo = '' } = useParams()
  const branches = useAsync(
    (signal) => listBranches(namespace, repo, signal),
    [namespace, repo],
  )
  const repoPerms = useAsync(
    (signal) => fetchRepoPermissions(namespace, repo, signal),
    [namespace, repo],
  )
  const validated = useAsync(
    (signal) => fetchValidatedBranches(namespace, repo, signal),
    [namespace, repo],
  )
  const validatedSet = useMemo(() => {
    if (validated.kind !== 'ok') return new Set<string>()
    return new Set(validated.data.validatedBranches)
  }, [validated])
  const canWrite =
    repoPerms.kind === 'ok' && repoPerms.data.contentsWrite === true
  const canMarkValidated =
    repoPerms.kind === 'ok' && repoPerms.data.manageCollaborators === true
  const isApprover = repoPerms.kind === 'ok' && repoPerms.data.isApprover === true

  const [filter, setFilter] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [fromName, setFromName] = useState('main')
  const [sourceType, setSourceType] = useState<SourceType>('branch')
  const [fromCommit, setFromCommit] = useState('')
  const [markValidated, setMarkValidated] = useState(false)
  const [unsetRows, setUnsetRows] = useState<DispositionCommitRow[]>([])
  const [disposition, setDisposition] = useState<DispositionMap>({})
  const [markTarget, setMarkTarget] = useState<string | null>(null)
  const [markUnsetRows, setMarkUnsetRows] = useState<DispositionCommitRow[]>([])
  const [markDisposition, setMarkDisposition] = useState<DispositionMap>({})
  const [markLoadingUnset, setMarkLoadingUnset] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [metaByName, setMetaByName] = useState<Record<string, BranchMeta>>({})
  const me = useAsync((signal) => fetchAuthMe(signal), [])
  const signer =
    me.kind === 'ok' && me.data.authenticated ? me.data.user : null
  const profiles = usePrincipalProfiles(
    Object.values(metaByName).map((m) => m.commit?.author ?? ''),
  )

  const branchList = branches.kind === 'ok' ? branches.data.branches : []
  const branchNames = useMemo(
    () => branchList.map((b) => b.name),
    [branchList],
  )
  const defaultBranch = useMemo(
    () => resolveDefaultBranch(branchNames, namespace, repo),
    [branchNames, namespace, repo],
  )

  useEffect(() => {
    if (branchNames.length === 0) {
      setFromName(defaultBranch)
      return
    }
    setFromName((prev) => (branchNames.includes(prev) ? prev : defaultBranch))
  }, [branchNames, defaultBranch])

  const branchTipsKey = useMemo(
    () => branchList.map((b) => `${b.name}:${b.commit_id}`).join('|'),
    [branchList],
  )

  useEffect(() => {
    if (branches.kind !== 'ok') return
    const list = branches.data.branches
    if (list.length === 0) {
      setMetaByName({})
      return
    }
    const controller = new AbortController()
    const defaultTip =
      list.find((b) => b.name === defaultBranch)?.commit_id ?? ''

    void (async () => {
      const next: Record<string, BranchMeta> = {}
      await Promise.all(
        list.map(async (b) => {
          let commit: Commit | undefined
          try {
            const res = await getCommit(
              namespace,
              repo,
              b.commit_id,
              controller.signal,
            )
            commit = res.commit
          } catch {
            commit = undefined
          }

          let ahead: number | null = 0
          if (b.name === defaultBranch) {
            ahead = 0
          } else if (defaultTip && b.commit_id === defaultTip) {
            ahead = 0
          } else if (defaultTip) {
            try {
              const cmp = await compareCommits(
                namespace,
                repo,
                defaultBranch,
                b.name,
                controller.signal,
              )
              ahead = cmp.compare.commits?.length ?? 0
            } catch {
              ahead = null
            }
          } else {
            ahead = null
          }

          next[b.name] = { commit, ahead }
        }),
      )
      if (!controller.signal.aborted) setMetaByName(next)
    })()

    return () => controller.abort()
    // branchTipsKey captures name+tip identity; avoid depending on branches object identity
  }, [branchTipsKey, branches.kind, defaultBranch, namespace, repo])

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    if (!needle) return branchList
    return branchList.filter((b) => b.name.toLowerCase().includes(needle))
  }, [branchList, filter])

  const branchSortFields = useMemo<SortFields<(typeof branchList)[number]>>(
    () => ({ name: (b) => b.name, created: (b) => metaByName[b.name]?.commit?.timestamp }),
    [metaByName],
  )
  const sort = useListSort('branches', branchSortFields)
  const favs = useFavorites()
  const ordered = useMemo(
    () => sort.apply(filtered, (b) => favs.has('branch', `${namespace}/${repo}@${b.name}`)),
    [filtered, sort.apply, favs, namespace, repo],
  )

  const nameValid = newName.trim().length >= 2
  const nameTaken = branchNames.includes(newName.trim())
  const sourceBranch = fromName.trim() || defaultBranch
  const commitOk = sourceType !== 'commit' || fromCommit.length > 0
  const markBlockedByApprover =
    markValidated && canMarkValidated && unsetRows.length > 0 && !isApprover
  const markExistingBlockedByApprover =
    !!markTarget && markUnsetRows.length > 0 && !isApprover
  const canCreate =
    nameValid &&
    !nameTaken &&
    commitOk &&
    !!sourceBranch &&
    !busy &&
    !markBlockedByApprover

  function createErrorMessage(err: unknown, source: string): string {
    if (err instanceof OxenApiError) {
      const raw = err.message.trim()
      if (/resource_not_found/i.test(raw)) {
        return `Source branch “${source}” was not found.`
      }
      if (/validated branch is write-protected/i.test(raw)) {
        return `“${source}” is validated — tip writes are refused. Open a merge request and have an Approver sign it.`
      }
      return raw || 'Action failed'
    }
    if (err instanceof Error) {
      const raw = err.message.trim()
      if (/validated branch is write-protected/i.test(raw)) {
        return `“${source}” is validated — tip writes are refused. Open a merge request and have an Approver sign it.`
      }
      return err.message
    }
    return 'Action failed'
  }

  async function run(action: () => Promise<void>, sourceForError = sourceBranch) {
    setBusy(true)
    setError(null)
    try {
      await action()
      branches.reload()
    } catch (err) {
      if (isCeremonyCancelled(err)) return
      setError(createErrorMessage(err, sourceForError))
    } finally {
      setBusy(false)
    }
  }

  function resetCreateForm() {
    setNewName('')
    setFromCommit('')
    setSourceType('branch')
    setFromName(defaultBranch)
    setMarkValidated(false)
    setUnsetRows([])
    setDisposition({})
  }

  function resetMarkExisting() {
    setMarkTarget(null)
    setMarkUnsetRows([])
    setMarkDisposition({})
    setMarkLoadingUnset(false)
  }

  const tipRevisionForMark =
    sourceType === 'commit' && fromCommit.trim()
      ? fromCommit.trim()
      : fromName

  useEffect(() => {
    if (!createOpen || !markValidated || !canMarkValidated) {
      setUnsetRows([])
      setDisposition({})
      return
    }
    let cancelled = false
    void listUnsetTipCommits(namespace, repo, tipRevisionForMark)
      .then((rows) => {
        if (cancelled) return
        setUnsetRows(rows)
        setDisposition(defaultDispositionMap(rows.map((r) => r.id)))
      })
      .catch(() => {
        if (cancelled) return
        setUnsetRows([])
        setDisposition({})
      })
    return () => {
      cancelled = true
    }
  }, [
    createOpen,
    markValidated,
    canMarkValidated,
    namespace,
    repo,
    tipRevisionForMark,
  ])

  useEffect(() => {
    const branch = markTarget?.trim()
    if (!branch || !canMarkValidated) {
      setMarkUnsetRows([])
      setMarkDisposition({})
      setMarkLoadingUnset(false)
      return
    }
    let cancelled = false
    setMarkLoadingUnset(true)
    void listUnsetTipCommits(namespace, repo, branch)
      .then((rows) => {
        if (cancelled) return
        setMarkUnsetRows(rows)
        setMarkDisposition(defaultDispositionMap(rows.map((r) => r.id)))
      })
      .catch(() => {
        if (cancelled) return
        setMarkUnsetRows([])
        setMarkDisposition({})
      })
      .finally(() => {
        if (!cancelled) setMarkLoadingUnset(false)
      })
    return () => {
      cancelled = true
    }
  }, [markTarget, canMarkValidated, namespace, repo])

  function onCreate(e: FormEvent) {
    e.preventDefault()
    if (!canCreate) return
    const source = sourceBranch
    const name = newName.trim()
    const wantValidated = canMarkValidated && markValidated
    void run(async () => {
      if (sourceType === 'commit') {
        await createBranch(namespace, repo, name, source)
        await updateBranch(namespace, repo, name, fromCommit)
      } else {
        await createBranch(namespace, repo, name, source)
      }
      if (wantValidated) {
        const map =
          Object.keys(disposition).length > 0
            ? coerceDispositionForSigner(disposition, unsetRows, signer)
            : undefined
        await markBranchValidated(namespace, repo, name, {
          disposition: map,
        })
        validated.reload()
      }
      resetCreateForm()
      setCreateOpen(false)
    }, source)
  }

  async function onDelete(name: string) {
    if (name === defaultBranch) return
    if (
      !(await confirmDelete({
        title: `Delete branch ${name}`,
        detail: `Branch “${name}” will be removed from ${namespace}/${repo}. Commits may become unreachable.`,
        confirmWord: name,
      }))
    ) {
      return
    }
    void run(async () => {
      await deleteBranch(namespace, repo, name)
    })
  }

  function onUnmark(name: string) {
    if (!canMarkValidated) return
    const validatedNames =
      validated.kind === 'ok' ? validated.data.validatedBranches : []
    const last = validatedNames.length === 1 && validatedNames[0] === name
    const detail = last
      ? `“${name}” is the only validated branch. After this, tip writes are allowed on every branch until another is marked. Continue?`
      : `Unmark “${name}”? Direct tip writes will be allowed again on that branch.`
    if (!window.confirm(detail)) return
    void run(async () => {
      await unmarkBranchValidated(namespace, repo, name)
      validated.reload()
    }, name)
  }

  function onMarkExisting(e: FormEvent) {
    e.preventDefault()
    const branch = markTarget?.trim()
    if (!branch || markExistingBlockedByApprover || markLoadingUnset) return
    const map =
      Object.keys(markDisposition).length > 0
        ? coerceDispositionForSigner(markDisposition, markUnsetRows, signer)
        : undefined
    void run(async () => {
      await markBranchValidated(namespace, repo, branch, { disposition: map })
      validated.reload()
      resetMarkExisting()
    }, branch)
  }

  async function copyName(name: string) {
    try {
      await navigator.clipboard.writeText(name)
      setCopied(name)
      window.setTimeout(
        () => setCopied((cur) => (cur === name ? null : cur)),
        1500,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not copy branch name')
    }
  }

  const basePath = `/n/${encodeURIComponent(namespace)}/r/${encodeURIComponent(repo)}`

  return (
    <main className="page branches-page">
      <BranchesSubNav />
      <div className="branches-page-head">
        <div>
          <h1 className="branches-title">Branches</h1>
          <p className="lede">
            Maintain multiple versions of your data, without stepping on each
            other&apos;s toes.
            {canMarkValidated ? (
              <>
                {' '}
                Mark or unmark validated tips here, or in{' '}
                <Link to={`${basePath}/settings#repo-validated-branches`}>
                  repository settings
                </Link>
                .
              </>
            ) : null}
          </p>
        </div>
        {canWrite ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => setCreateOpen(true)}
          >
            <ActionGitBranch size={14} aria-hidden="true" className="button-label-icon" />New branch
          </button>
        ) : null}
      </div>

      <ListToolbar
        id="branches"
        sort={sort}
        search={{ value: filter, onChange: setFilter, placeholder: 'Filter branches…', disabled: branches.kind !== 'ok' }}
      />

      <StateBlock
        loading={branches.kind === 'loading'}
        error={branches.kind === 'error' ? branches.message : null}
        errorPurpose="view branches"
        empty={branches.kind === 'ok' && branchList.length === 0}
        emptyMessage="No branches yet."
      >
        {branches.kind === 'ok' && (
          <div className="branches-table-wrap">
            {filtered.length === 0 ? (
              <p className="muted">No matching branches.</p>
            ) : (
              <table className="branches-table">
                <thead>
                  <tr>
                    <th scope="col">Branch</th>
                    <th scope="col">Updated</th>
                    <th scope="col">Commits ahead</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {ordered.map((b) => {
                    const isDefault = b.name === defaultBranch
                    const isValidated = validatedSet.has(b.name)
                    const meta = metaByName[b.name]
                    const ahead = meta?.ahead
                    const commit = meta?.commit
                    const compareHref = `${basePath}/compare?base=${encodeURIComponent(defaultBranch)}&head=${encodeURIComponent(b.name)}`
                    const treeHref = `${basePath}/tree/${encodeURIComponent(b.name)}`
                    const branchHref = `${basePath}/branches/${encodeURIComponent(b.name)}`

                    return (
                      <tr
                        key={b.name}
                        data-branch={b.name}
                        data-commit-id={b.commit_id}
                      >
                        <td className="branches-col-name">
                          <div className="branch-title-row">
                            <FavoriteStar type="branch" id={`${namespace}/${repo}@${b.name}`} label={b.name} />
                            <span className="branch-pill">
                              <Link className="branch-pill-link" to={branchHref}>
                                <BranchIcon />
                                <span className="mono">{b.name}</span>
                              </Link>
                              <button
                                type="button"
                                className="branch-copy"
                                title={
                                  copied === b.name
                                    ? 'Copied'
                                    : 'Copy branch name'
                                }
                                aria-label={
                                  copied === b.name
                                    ? `Copied ${b.name}`
                                    : `Copy branch name ${b.name}`
                                }
                                onClick={() => void copyName(b.name)}
                              >
                                <CopyIcon size={12} />
                              </button>
                            </span>
                            {isDefault && (
                              <span className="pill default-branch">
                                default
                              </span>
                            )}
                            {isValidated && (
                              <span
                                className="pill validated-branch"
                                title="Tip writes refused; content arrives via signed merge"
                              >
                                validated
                              </span>
                            )}
                          </div>
                        </td>
                        <td
                          className="branches-col-updated"
                          title={
                            commit
                              ? `${commit.message}\n${b.commit_id}`
                              : b.commit_id
                          }
                        >
                          {commit ? (
                            <div className="branch-updated">
                              <UserRef
                                author={commit.author || 'unknown'}
                                storedEmail={commit.email}
                                profiles={profiles}
                              />
                              <span
                                className="branch-updated-time muted"
                                title={commit.timestamp}
                              >
                                {formatRelativeTime(commit.timestamp)}
                              </span>
                              <span className="sr-only mono">
                                {b.commit_id.slice(0, 12)}
                              </span>
                            </div>
                          ) : (
                            <span className="mono muted" title={b.commit_id}>
                              {b.commit_id.slice(0, 12)}
                            </span>
                          )}
                        </td>
                        <td className="branches-col-ahead">
                          {isDefault ? (
                            <span className="muted">—</span>
                          ) : ahead === null ? (
                            <span className="muted">—</span>
                          ) : (
                            <span>{ahead}</span>
                          )}
                        </td>
                        <td className="branches-col-actions">
                          <div className="branch-row-actions">
                            <Link
                              className="icon-round"
                              to={`${basePath}/commits?branch=${encodeURIComponent(b.name)}`}
                              aria-label={`History for ${b.name}`}
                              title={`History for ${b.name}`}
                            >
                              <History size={14} aria-hidden />
                            </Link>
                            <Link
                              className="icon-round"
                              to={treeHref}
                              aria-label={`Browse files on ${b.name}`}
                              title={`Browse files on ${b.name}`}
                            >
                              <FolderOpen size={14} aria-hidden />
                            </Link>
                            <Link
                              className="icon-round"
                              to={`${branchHref}#metadata`}
                              aria-label={`Metadata for ${b.name}`}
                              title={`View or edit metadata for ${b.name}`}
                            >
                              <Tags size={14} aria-hidden />
                            </Link>
                            {isDefault ? (
                              <span
                                className="icon-round branch-action-faded"
                                aria-disabled="true"
                                title="Compare is for other branches against the default"
                              >
                                <ArrowLeftRight size={14} aria-hidden />
                              </span>
                            ) : (
                              <Link
                                className="icon-round"
                                to={compareHref}
                                aria-label={`Compare ${b.name} with ${defaultBranch}`}
                                title={`Compare ${b.name} with ${defaultBranch}`}
                              >
                                <ArrowLeftRight size={14} aria-hidden />
                              </Link>
                            )}
                            {canWrite ? (
                              <Link
                                className="icon-round"
                                to={`${branchHref}#power-tools`}
                                aria-label={`Power tools for ${b.name}`}
                                title={`Power tools for ${b.name}`}
                              >
                                <Wrench size={14} aria-hidden />
                              </Link>
                            ) : null}
                            {canMarkValidated && isValidated ? (
                              <button
                                type="button"
                                className="icon-round"
                                disabled={busy || !!markTarget}
                                title={`Unmark validated branch ${b.name}`}
                                aria-label={`Unmark validated branch ${b.name}`}
                                data-testid={`branch-unmark-${b.name}`}
                                onClick={() => onUnmark(b.name)}
                              >
                                <ActionShieldOff size={14} aria-hidden />
                              </button>
                            ) : null}
                            {canMarkValidated && !isValidated ? (
                              <button
                                type="button"
                                className="icon-round"
                                disabled={busy || !!markTarget}
                                title={`Mark ${b.name} validated`}
                                aria-label={`Mark ${b.name} validated`}
                                data-testid={`branch-mark-${b.name}`}
                                onClick={() => setMarkTarget(b.name)}
                              >
                                <ActionShieldCheck size={14} aria-hidden />
                              </button>
                            ) : null}
                            {canWrite && !isDefault ? (
                              <button
                                type="button"
                                className="icon-round branch-delete"
                                disabled={busy}
                                title={`Delete ${b.name}`}
                                aria-label={`Delete branch ${b.name}`}
                                onClick={() => void onDelete(b.name)}
                              >
                                <TrashIcon />
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}
      </StateBlock>

      {markTarget ? (
        <Modal
          title={`Mark “${markTarget}” validated`}
          onClose={() => {
            if (!busy) resetMarkExisting()
          }}
        >
          <form className="form" onSubmit={onMarkExisting} data-testid="branch-mark-form">
            <p className="muted small">
              Tip writes will be refused; content arrives only via signed merge.
              Still-Unset tip commits need a disposition map (ADR 0009).
              {markExistingBlockedByApprover
                ? ' Marking this tip also requires Approver.'
                : null}
            </p>
            {markLoadingUnset ? (
              <p className="muted small" role="status">
                Checking Unset tip commits…
              </p>
            ) : null}
            {!markLoadingUnset && markUnsetRows.length > 0 ? (
              <DispositionTable
                rows={markUnsetRows}
                value={markDisposition}
                onChange={setMarkDisposition}
                signer={signer}
                disabled={busy || markExistingBlockedByApprover}
                heading="Unset tip commits"
                lead="Choose Valid or Invalid for each still-Unset tip commit. Defaults are Valid. You cannot set Valid on commits you authored."
              />
            ) : null}
            <div className="btn-row modal-actions">
              <button
                type="button"
                className="btn ghost"
                disabled={busy}
                onClick={() => resetMarkExisting()}
              >
                <ActionX size={14} aria-hidden="true" className="button-label-icon" />
                Cancel
              </button>
              <button
                className="btn primary"
                type="submit"
                disabled={
                  busy || markLoadingUnset || markExistingBlockedByApprover
                }
                data-testid="branch-mark-submit"
                title={
                  markExistingBlockedByApprover
                    ? 'Approver required to mark a tip with Unset commits'
                    : undefined
                }
              >
                <ActionShieldCheck
                  size={14}
                  aria-hidden="true"
                  className="button-label-icon"
                />
                Mark validated
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {createOpen && (
        <Modal
          title="Create a branch"
          onClose={() => {
            resetCreateForm()
            setCreateOpen(false)
          }}
        >
          <form className="form" onSubmit={onCreate}>
            <label>
              Branch name
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                autoFocus
                required
                minLength={2}
                name="branch-name"
                aria-invalid={newName.length > 0 && !nameValid}
              />
            </label>
            {newName.length > 0 && !nameValid && (
              <p className="field-hint error-text">at least 2 characters</p>
            )}
            {nameTaken && (
              <p className="field-hint error-text">Branch already exists</p>
            )}
            <label>
              Source type
              <select
                value={sourceType}
                onChange={(e) => {
                  setSourceType(e.target.value as SourceType)
                  setFromCommit('')
                }}
                aria-label="Source type"
              >
                <option value="branch">Branch</option>
                <option value="commit">Commit</option>
              </select>
            </label>
            <label>
              {sourceType === 'commit' ? 'Branch to pick the commit from' : 'Source branch'}
              <select
                value={fromName}
                onChange={(e) => {
                  setFromName(e.target.value)
                  setFromCommit('')
                }}
                required
                aria-label={sourceType === 'commit' ? 'Commit branch' : 'Source branch'}
              >
                {branchNames.length > 0 ? (
                  branchNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))
                ) : (
                  <option value={fromName || defaultBranch}>
                    {fromName || defaultBranch}
                  </option>
                )}
              </select>
            </label>
            {sourceType === 'commit' && (
              <CommitSelector
                namespace={namespace}
                repo={repo}
                branch={fromName}
                value={fromCommit}
                onChange={setFromCommit}
                label="Commit"
              />
            )}
            {canMarkValidated ? (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={markValidated}
                  disabled={busy}
                  onChange={(e) => setMarkValidated(e.target.checked)}
                  data-testid="create-branch-validated"
                />
                <span>
                  Mark validated
                  <span className="muted small">
                    {' '}
                    — tip writes refused; Unset tip commits signed via disposition map
                    {markBlockedByApprover
                      ? '; Approver required for this tip’s Unset history'
                      : !isApprover
                        ? '; Approver required when the tip has Unset history'
                        : ''}
                  </span>
                </span>
              </label>
            ) : null}
            {canMarkValidated && markValidated && unsetRows.length > 0 ? (
              <DispositionTable
                rows={unsetRows}
                value={disposition}
                onChange={setDisposition}
                signer={signer}
                disabled={busy || markBlockedByApprover}
                heading="Unset tip commits"
                lead="Choose Valid or Invalid for each still-Unset tip commit. Defaults are Valid. You cannot set Valid on commits you authored."
              />
            ) : null}
            <div className="btn-row modal-actions">
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  resetCreateForm()
                  setCreateOpen(false)
                }}
              >
                <ActionX size={14} aria-hidden="true" className="button-label-icon" />Cancel
              </button>
              <button className="btn primary" type="submit" disabled={!canCreate}>
                <ActionGitBranch size={14} aria-hidden="true" className="button-label-icon" />Create branch
              </button>
            </div>
          </form>
        </Modal>
      )}

      {error && <p className="flash flash-error" role="status">{error}</p>}
    </main>
  )
}
