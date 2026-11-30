import {
  ArrowLeftRight as ActionArrowLeftRight,
  FolderOpen as ActionFolderOpen,
  GitMerge as ActionGitMerge,
  History as ActionHistory,
  RefreshCw as ActionRefreshCw,
  ShieldCheck as ActionShieldCheck,
  ShieldOff as ActionShieldOff,
  Trash2 as ActionTrash2,
} from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { BranchesSubNav } from '../components/BranchesSubNav'
import { DispositionTable } from '../components/DispositionTable'
import { Modal } from '../components/Modal'
import { UserRef } from '../components/UserRef'
import { MetaPanel } from '../components/MetaPanel'
import { QcInvalidWarning } from '../components/QcInvalidWarning'
import { StateBlock } from '../components/StateBlock'
import { useAsync } from '../hooks/useAsync'
import { useCommitQc } from '../hooks/useCommitQc'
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
import { compareCommits, deleteBranch, getCommit, listBranches, listCommitHistory, mergeCommitIntoBranch, updateBranch } from '../lib/oxen/api'
import { formatRelativeTime } from '../lib/time'
import { FavoriteStar } from '../components/FavoriteStar'
import {
  fetchValidatedBranches,
  markBranchValidated,
  unmarkBranchValidated,
} from '../lib/validatedBranches'

export function BranchPage() {
  const { namespace = '', repo = '', branch = '' } = useParams()
  return <BranchDetail key={`${namespace}/${repo}@${branch}`} namespace={namespace} repo={repo} branch={branch} />
}

function BranchDetail({ namespace, repo, branch }: { namespace: string; repo: string; branch: string }) {
  const navigate = useNavigate()
  const { hash } = useLocation()
  const base = `/n/${encodeURIComponent(namespace)}/r/${encodeURIComponent(repo)}`
  const encodedBranch = encodeURIComponent(branch)
  const state = useAsync(async signal => {
    const [branches, validated] = await Promise.all([
      listBranches(namespace, repo, signal),
      fetchValidatedBranches(namespace, repo, signal),
    ])
    const detail = branches.branches.find(b => b.name === branch)
    if (!detail) throw new Error(`Branch "${branch}" not found`)
    const defaultBranch = resolveDefaultBranch(branches.branches.map(b => b.name), namespace, repo)
    const commit = await getCommit(namespace, repo, detail.commit_id, signal)
    return {
      branch: detail,
      commit: commit.commit,
      defaultBranch,
      isValidated: validated.validatedBranches.includes(branch),
      validatedCount: validated.validatedBranches.length,
    }
  }, [namespace, repo, branch])
  const repoPerms = useAsync(
    (signal) => fetchRepoPermissions(namespace, repo, signal),
    [namespace, repo],
  )
  const me = useAsync((signal) => fetchAuthMe(signal), [])
  const signer =
    me.kind === 'ok' && me.data.authenticated ? me.data.user : null
  const canMarkValidated =
    repoPerms.kind === 'ok' && repoPerms.data.manageCollaborators === true
  const isApprover = repoPerms.kind === 'ok' && repoPerms.data.isApprover === true
  const [commitId, setCommitId] = useState('')
  const [clientCommitId, setClientCommitId] = useState('')
  const [serverCommitId, setServerCommitId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [markOpen, setMarkOpen] = useState(false)
  const [markUnsetRows, setMarkUnsetRows] = useState<DispositionCommitRow[]>([])
  const [markDisposition, setMarkDisposition] = useState<DispositionMap>({})
  const [markLoadingUnset, setMarkLoadingUnset] = useState(false)
  const data = state.kind === 'ok' ? state.data : null
  const defaultBranch = data?.defaultBranch
  const markBlockedByApprover =
    markOpen && markUnsetRows.length > 0 && !isApprover
  const comparison = useAsync(async signal => {
    if (!defaultBranch || branch === defaultBranch) return 0
    const result = await compareCommits(namespace, repo, defaultBranch, branch, signal)
    return result.compare.commits?.length ?? 0
  }, [namespace, repo, branch, defaultBranch, data?.branch.commit_id])
  const loaded = !!data
  const history = useAsync(async signal => (await listCommitHistory(namespace, repo, branch, signal)).commits, [namespace, repo, branch, data?.branch.commit_id])
  const { summary: qcSummary } = useCommitQc(namespace, repo, history.kind === 'ok' ? history.data : null)
  useEffect(() => {
    if (loaded && (hash === '#metadata' || hash === '#power-tools')) {
      document.getElementById(hash.slice(1))?.scrollIntoView()
    }
  }, [hash, loaded])

  useEffect(() => {
    if (!markOpen) {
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
  }, [markOpen, namespace, repo, branch])

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      await action()
      state.reload()
    } catch (err) {
      if (isCeremonyCancelled(err)) return
      const raw = err instanceof Error ? err.message : 'Branch action failed'
      setError(
        /validated branch is write-protected/i.test(raw)
          ? `“${branch}” is validated — tip writes are refused. Open a merge request and have an Approver sign it.`
          : raw,
      )
    } finally {
      setBusy(false)
    }
  }

  function onUnmark() {
    if (!canMarkValidated || !data?.isValidated) return
    const last = data.validatedCount === 1
    const detail = last
      ? `“${branch}” is the only validated branch. After this, tip writes are allowed on every branch until another is marked. Continue?`
      : `Unmark “${branch}”? Direct tip writes will be allowed again on that branch.`
    if (!window.confirm(detail)) return
    void run(async () => {
      await unmarkBranchValidated(namespace, repo, branch)
      setInfo(`Unmarked “${branch}”`)
    })
  }

  function onMarkSubmit(e: FormEvent) {
    e.preventDefault()
    if (!canMarkValidated || markBlockedByApprover || markLoadingUnset) return
    const map =
      Object.keys(markDisposition).length > 0
        ? coerceDispositionForSigner(markDisposition, markUnsetRows, signer)
        : undefined
    void run(async () => {
      await markBranchValidated(namespace, repo, branch, { disposition: map })
      setMarkOpen(false)
      setInfo(`“${branch}” is now validated`)
    })
  }

  function onUpdate(e: FormEvent) {
    e.preventDefault()
    if (!commitId.trim()) return
    void run(async () => {
      await updateBranch(namespace, repo, branch, commitId.trim())
      setCommitId('')
      setInfo('Branch tip updated.')
    })
  }

  return <main className="page branch-page">
    <BranchesSubNav />
    <div className="page-head">
      <div>
        <Link to={`${base}/branches`} className="small">All branches</Link>
        <h1>Branch: <span className="mono">{branch}</span> <FavoriteStar type="branch" id={`${namespace}/${repo}@${branch}`} label={branch} /></h1>
      </div>
      <div className="btn-row">
        <Link className="btn ghost" to={`${base}/tree/${encodedBranch}`}><ActionFolderOpen size={14} aria-hidden="true" className="button-label-icon" />Browse files</Link>
        <Link className="btn ghost" to={`${base}/commits?branch=${encodedBranch}`}><ActionHistory size={14} aria-hidden="true" className="button-label-icon" />History</Link>
        {data && branch !== data.defaultBranch && <Link className="btn ghost" to={`${base}/compare?base=${encodeURIComponent(data.defaultBranch)}&head=${encodedBranch}`}><ActionArrowLeftRight size={14} aria-hidden="true" className="button-label-icon" />Compare</Link>}
        {canMarkValidated && data?.isValidated ? (
          <button
            type="button"
            className="btn ghost"
            disabled={busy}
            data-testid="branch-detail-unmark"
            onClick={() => onUnmark()}
          >
            <ActionShieldOff size={14} aria-hidden="true" className="button-label-icon" />
            Unmark validated
          </button>
        ) : null}
        {canMarkValidated && data && !data.isValidated ? (
          <button
            type="button"
            className="btn ghost"
            disabled={busy}
            data-testid="branch-detail-mark"
            onClick={() => setMarkOpen(true)}
          >
            <ActionShieldCheck size={14} aria-hidden="true" className="button-label-icon" />
            Mark validated
          </button>
        ) : null}
      </div>
    </div>
    {info && <p className="flash flash-success" role="status">{info}</p>}
    {error && <p className="flash flash-error" role="alert">{error}</p>}
    <StateBlock loading={state.kind === 'loading'} error={state.kind === 'error' ? state.message : null} onRetry={state.reload}>
      {data && <>
        <QcInvalidWarning namespace={namespace} repo={repo} summary={qcSummary} scope={`branch ${branch}`} advice="Review Invalid commits before merging or releasing." />
        {data.isValidated ? (
          <p className="flash flash-info" role="status" data-testid="branch-validated-notice">
            This tip is validated — direct writes, tip moves, and delete are refused.
            Change content on another branch and open a merge request for an Approver to sign.
          </p>
        ) : null}
        <section className="panel" aria-labelledby="branch-info-heading">
          <h2 id="branch-info-heading">Branch info</h2>
          <dl>
            <dt>Name</dt>
            <dd className="mono">
              {branch}{' '}
              {branch === data.defaultBranch && (
                <span className="pill default-branch">default</span>
              )}{' '}
              {data.isValidated && (
                <span
                  className="pill validated-branch"
                  title="Tip writes refused; content arrives via signed merge"
                >
                  validated
                </span>
              )}
            </dd>
            <dt>Tip commit</dt><dd><Link className="mono" to={`${base}/commits/${encodeURIComponent(data.commit.id)}`}>{data.commit.id}</Link></dd>
            <dt>Message</dt><dd>{data.commit.message}</dd>
            <dt>Author</dt>
            <dd>
              <UserRef
                author={data.commit.author || 'unknown'}
                storedEmail={data.commit.email}
              />
            </dd>
            <dt>Updated</dt><dd title={data.commit.timestamp}>{formatRelativeTime(data.commit.timestamp)}</dd>
            {branch !== data.defaultBranch && <><dt>Commits ahead of {data.defaultBranch}</dt><dd>
              <StateBlock loading={comparison.kind === 'loading'} error={comparison.kind === 'error' ? comparison.message : null} onRetry={comparison.reload}>
                {comparison.kind === 'ok' ? comparison.data : null}
              </StateBlock>
            </dd></>}
          </dl>
        </section>
        <section id="metadata" aria-label="Branch metadata">
          <MetaPanel type="branch" id={`${namespace}/${repo}@${branch}`} defaultOpen />
        </section>
        <details id="power-tools" className="panel" open>
          <summary>Power tools</summary>
          {data.isValidated ? (
            <p className="muted small">
              Tip-changing tools are disabled while this branch is validated.
              Unmark it first, or land changes through a signed merge request.
            </p>
          ) : null}
          <fieldset className="meta-editable" disabled={busy || data.isValidated}>
            <h3 className="subhead">Point branch at commit</h3>
            <form className="form" onSubmit={onUpdate}>
              <label>Commit ID<input value={commitId} onChange={e => setCommitId(e.target.value)} placeholder={data.branch.commit_id} className="mono" required /></label>
              <button className="btn ghost" type="submit" disabled={!commitId.trim() || data.isValidated}><ActionRefreshCw size={14} aria-hidden="true" className="button-label-icon" />Update tip</button>
            </form>
            <h3 className="subhead">Merge commit into branch</h3>
            <p className="muted small">Combine an incoming (client) commit with the branch tip (server). On conflict the server tip is unchanged. To merge branches, use the <Link to={`${base}/merge`}>Merge</Link> page.</p>
            <form className="form" onSubmit={e => {
              e.preventDefault()
              if (!clientCommitId.trim() || data.isValidated) return
              void run(async () => {
                const res = await mergeCommitIntoBranch(namespace, repo, branch, clientCommitId.trim(), serverCommitId.trim() || data.branch.commit_id)
                setInfo(`Branch tip after merge: ${res.commit.id.slice(0, 12)} — ${res.commit.message}`)
                setClientCommitId('')
                setServerCommitId('')
              })
            }}>
              <label>Client commit (incoming)<input value={clientCommitId} onChange={e => setClientCommitId(e.target.value)} placeholder="commit id to merge in" required className="mono" /></label>
              <label>Server commit (branch tip)<input value={serverCommitId} onChange={e => setServerCommitId(e.target.value)} placeholder={data.branch.commit_id} className="mono" /></label>
              <button className="btn" type="submit" disabled={!clientCommitId.trim() || data.isValidated}><ActionGitMerge size={14} aria-hidden="true" className="button-label-icon" />Merge into branch</button>
            </form>
            <h3 className="subhead">Delete branch</h3>
            <button className="btn ghost" type="button" disabled={branch === data.defaultBranch || data.isValidated} onClick={async () => {
              if (branch === data.defaultBranch || data.isValidated || !await confirmDelete({
                title: `Delete branch ${branch}`, detail: `Branch "${branch}" will be removed from ${namespace}/${repo}. Commits may become unreachable.`, confirmWord: branch,
              })) return
              void run(async () => {
                await deleteBranch(namespace, repo, branch)
                navigate(`${base}/branches`)
              })
            }}><ActionTrash2 size={14} aria-hidden="true" className="button-label-icon" />{branch === data.defaultBranch ? 'Cannot delete default branch' : data.isValidated ? 'Unmark before delete' : 'Delete branch'}</button>
          </fieldset>
        </details>
      </>}
    </StateBlock>
    {markOpen ? (
      <Modal
        title={`Mark “${branch}” validated`}
        onClose={() => {
          if (!busy) setMarkOpen(false)
        }}
      >
        <form className="form" onSubmit={onMarkSubmit} data-testid="branch-detail-mark-form">
          <p className="muted small">
            Tip writes will be refused; content arrives only via signed merge.
            Still-Unset tip commits need a disposition map (ADR 0009).
            {markBlockedByApprover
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
              disabled={busy || markBlockedByApprover}
              heading="Unset tip commits"
              lead="Choose Valid or Invalid for each still-Unset tip commit. Defaults are Valid. You cannot set Valid on commits you authored."
            />
          ) : null}
          <div className="btn-row modal-actions">
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => setMarkOpen(false)}
            >
              Cancel
            </button>
            <button
              className="btn primary"
              type="submit"
              disabled={busy || markLoadingUnset || markBlockedByApprover}
              data-testid="branch-detail-mark-submit"
            >
              <ActionShieldCheck size={14} aria-hidden="true" className="button-label-icon" />
              Mark validated
            </button>
          </div>
        </form>
      </Modal>
    ) : null}
  </main>
}
