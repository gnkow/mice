import { Check as ActionCheck, X as ActionX } from 'lucide-react'
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { Link } from 'react-router-dom'
import { DispositionTable } from './DispositionTable'
import { SigningChallengeInterstitial } from './SigningChallengeInterstitial'
import { StateBlock } from './StateBlock'
import { UserRef } from './UserRef'
import { useAsync } from '../hooks/useAsync'
import { fetchCommitsQc, normalizeCommitQc } from '../lib/commitQc'
import {
  MERGE_COMMIT_DISPOSITION_KEY,
  coerceDispositionForSigner,
  defaultDispositionMap,
  type DispositionCommitRow,
  type DispositionMap,
} from '../lib/disposition'
import {
  CEREMONY_NOTICE,
  CHANGE_CONTROL_ID_HINT,
  isValidChangeControlId,
  suggestChangeControlId,
} from '../lib/reasonPrompt'
import {
  classifySigningChallenge,
  type SigningChallenge,
} from '../lib/signingChallenge'
import {
  continueToSigningReauth,
  pageResumePath,
  stashMergeSignResume,
} from '../lib/signingResume'
import {
  completeSignedMergeRequest,
  executeMergeSignature,
  fetchSigningPreview,
  mergeRefusalMessage,
} from '../lib/mergeRequests'
import { compareCommits } from '../lib/oxen/api'

const PLACEHOLDER = 'Why are you approving this merge into the validated branch?'

type Props = {
  mergeRequestId: string
  namespace: string
  repo: string
  /**
   * Modal shell (list Sign). Matches `ReasonPromptProvider` backdrop + form.
   * Page route uses the same form body without the overlay.
   */
  embedded?: boolean
  /** Prefill after step-up resume (reason / change-control). */
  initialReason?: string
  initialChangeControlId?: string
  onDismiss?: () => void
  onComplete?: () => void
}

/**
 * GxP merge signing ceremony — same UX shell as rename (`ReasonPromptProvider`),
 * with merge-bound preview (heads + manifest) instead of prepare-mutation.
 */
export function MergeRequestSignPanel({
  mergeRequestId,
  namespace,
  repo,
  embedded = false,
  initialReason,
  initialChangeControlId,
  onDismiss,
  onComplete,
}: Props) {
  const base = `/n/${encodeURIComponent(namespace)}/r/${encodeURIComponent(repo)}`

  const preview = useAsync(
    (signal) => fetchSigningPreview(mergeRequestId, signal),
    [mergeRequestId],
  )

  const dispositionRows = useAsync(
    async (signal): Promise<DispositionCommitRow[]> => {
      if (preview.kind !== 'ok') return []
      const data = preview.data
      const fromPreview = data.dispositionCommits
      let rows: DispositionCommitRow[]
      if (fromPreview && fromPreview.length > 0) {
        rows = fromPreview.map((c) => ({
          id: c.id,
          message: c.message?.trim() || '(no message)',
          author: c.author?.trim() || '',
          email: c.email?.trim() || undefined,
          timestamp: c.timestamp,
          currentQc: c.currentQc ? normalizeCommitQc(c.currentQc) : undefined,
        }))
      } else {
        const mr = data.mergeRequest
        const cmp = await compareCommits(
          namespace,
          repo,
          mr.expectedTargetHead,
          mr.expectedSourceHead,
          signal,
        )
        const commits = cmp.compare.commits
        const qc = await fetchCommitsQc(
          namespace,
          repo,
          commits.map((c) => c.id),
          signal,
        )
        rows = commits.map((c) => ({
          id: c.id,
          message: c.message,
          author: c.author,
          email: c.email,
          timestamp: c.timestamp,
          currentQc: qc[c.id],
        }))
      }
      // Synthetic merge-commit row (id remapped by auth after oxen merge).
      rows = [
        ...rows,
        {
          id: MERGE_COMMIT_DISPOSITION_KEY,
          message: 'Merge commit (created on complete)',
          author: '',
          isMergeCommit: true,
        },
      ]
      return rows
    },
    [
      preview.kind,
      preview.kind === 'ok' ? preview.data.hash : '',
      namespace,
      repo,
      mergeRequestId,
    ],
  )

  const [reason, setReason] = useState(() => initialReason?.trim() || '')
  const [changeControlId, setChangeControlId] = useState(
    () => initialChangeControlId?.trim() || suggestChangeControlId(),
  )
  const [disposition, setDisposition] = useState<DispositionMap>({})
  const [confirmedHash, setConfirmedHash] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | undefined>()
  const [success, setSuccess] = useState<string | null>(null)
  const [challenge, setChallenge] = useState<SigningChallenge | null>(null)

  const dispositionRowList =
    dispositionRows.kind === 'ok' ? dispositionRows.data : []
  const dispositionIds = useMemo(
    () => dispositionRowList.map((r) => r.id),
    [dispositionRowList],
  )

  useEffect(() => {
    if (dispositionIds.length === 0) return
    setDisposition((prev) => {
      const next = defaultDispositionMap(dispositionIds)
      // Preserve prior picks when the same ids reload.
      for (const id of dispositionIds) {
        if (prev[id] === 'valid' || prev[id] === 'invalid') next[id] = prev[id]!
      }
      return next
    })
  }, [dispositionIds.join(',')])
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const changeId = useId()
  const noticeId = useId()
  const reasonId = useId()
  const ccId = useId()
  const hashId = useId()
  const bindingId = useId()
  const errorTitleId = useId()

  useEffect(() => {
    if (!embedded || challenge) return
    const t = window.setTimeout(() => reasonRef.current?.focus(), 0)
    return () => window.clearTimeout(t)
  }, [embedded, challenge, preview.kind])

  useEffect(() => {
    if (!error) return
    const t = window.setTimeout(() => errorRef.current?.focus(), 0)
    return () => window.clearTimeout(t)
  }, [error])

  function applyChallenge(status: number, body: unknown): boolean {
    const next = classifySigningChallenge(status, body, {
      resumePath: pageResumePath(),
    })
    if (!next) return false
    setChallenge(next)
    setBusy(false)
    return true
  }

  function onReview(e: FormEvent) {
    e.preventDefault()
    if (
      !reason.trim() ||
      reason.trim().length < 10 ||
      !isValidChangeControlId(changeControlId) ||
      preview.kind !== 'ok' ||
      busy
    ) {
      return
    }
    setError(null)
    setErrorCode(undefined)
    setChallenge(null)
    setConfirmedHash(preview.data.hash)
  }

  async function onSignAndComplete() {
    if (preview.kind !== 'ok' || !confirmedHash || busy) return
    const data = preview.data
    if (confirmedHash !== data.hash) {
      setErrorCode('binding_mismatch')
      setError(
        mergeRefusalMessage(
          'binding_mismatch',
          'Content changed after display; signature invalidated',
        ),
      )
      setConfirmedHash(null)
      return
    }
    setBusy(true)
    setError(null)
    setErrorCode(undefined)
    setChallenge(null)
    try {
      let signature: { id: string; changeControlId?: string }
      try {
        signature = await executeMergeSignature({
          content: data.manifest ?? data.content ?? '',
          expectedHash: data.hash,
          binding: data.binding,
          manifest: data.manifest ?? data.content ?? '',
          changeControlId: changeControlId.trim(),
        })
      } catch (err) {
        const status =
          err && typeof err === 'object' && 'status' in err
            ? Number((err as { status: number }).status)
            : 0
        const body =
          err && typeof err === 'object' && 'body' in err
            ? (err as { body: unknown }).body
            : {}
        if (applyChallenge(status, body)) return
        if (status === 409) {
          setError(
            typeof body === 'object' &&
              body &&
              'error' in body &&
              typeof (body as { error: unknown }).error === 'string'
              ? (body as { error: string }).error
              : 'This change-control id was already used',
          )
          setConfirmedHash(null)
          setBusy(false)
          return
        }
        if (
          err instanceof Error &&
          /content changed after display/i.test(err.message)
        ) {
          setError(mergeRefusalMessage('binding_mismatch', err.message))
          setConfirmedHash(null)
          setBusy(false)
          return
        }
        throw err
      }

      const live = await fetchSigningPreview(mergeRequestId)
      if (live.hash !== confirmedHash) {
        setError(
          mergeRefusalMessage(
            'binding_mismatch',
            'Content changed after display; signature invalidated',
          ),
        )
        setConfirmedHash(null)
        setBusy(false)
        preview.reload()
        return
      }

      const result = await completeSignedMergeRequest(mergeRequestId, {
        signatureId: signature.id,
        reason: reason.trim(),
        changeControlId:
          signature.changeControlId?.trim() || changeControlId.trim(),
        ...(data.validatedTarget && Object.keys(disposition).length > 0
          ? {
              disposition: coerceDispositionForSigner(
                disposition,
                dispositionRowList,
                data.principal,
              ),
            }
          : {}),
      })
      setSuccess(
        `Signed merge completed · ${result.mergeCommitId.slice(0, 8)}`,
      )
      preview.reload()
      onComplete?.()
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code: string }).code)
          : undefined
      const status =
        err && typeof err === 'object' && 'status' in err
          ? Number((err as { status: number }).status)
          : 0
      // Prefer the refusal code from complete (e.g. restore_test_required). Only
      // fall back to audit_unavailable for opaque 503s with no code.
      const refusalCode =
        code ?? (status === 503 ? 'audit_unavailable' : undefined)
      setErrorCode(refusalCode)
      setError(
        mergeRefusalMessage(
          refusalCode,
          err instanceof Error ? err.message : 'Signed merge failed',
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  const reviewing = confirmedHash != null
  const hashStale =
    reviewing && preview.kind === 'ok' && confirmedHash !== preview.data.hash
  const canReview =
    reason.trim().length >= 10 &&
    isValidChangeControlId(changeControlId) &&
    !busy &&
    preview.kind === 'ok'

  const changeSummary =
    preview.kind === 'ok'
      ? `Approve merge ${preview.data.mergeRequest.sourceBranch} → ${preview.data.mergeRequest.targetBranch} on ${namespace}/${repo}`
      : `Approve merge request on ${namespace}/${repo}`

  const bindingBlock =
    preview.kind === 'ok' ? (
      <section
        className="reason-prompt-change merge-sign-binding"
        aria-labelledby={bindingId}
        data-testid="merge-sign-binding"
      >
        <h3 id={bindingId} className="reason-prompt-heading">
          Binding
        </h3>
        <dl className="merge-sign-facts">
          <div>
            <dt>Meaning</dt>
            <dd>
              <strong>Approved</strong>
              <span className="merge-sign-facts-sep" aria-hidden="true">
                ·
              </span>
              <UserRef
                author={`${preview.data.principal.iss}|${preview.data.principal.sub}`}
                name={preview.data.principal.name}
              />
            </dd>
          </div>
          <div>
            <dt>Heads</dt>
            <dd className="mono">
              {preview.data.mergeRequest.expectedSourceHead.slice(0, 8)}
              <span className="merge-sign-facts-sep" aria-hidden="true">
                /
              </span>
              {preview.data.mergeRequest.expectedTargetHead.slice(0, 8)}
            </dd>
          </div>
          <div>
            <dt>Content hash</dt>
            <dd data-testid="merge-sign-content-hash">
              <code className="inline-code merge-sign-hash">
                {preview.data.hash}
              </code>
            </dd>
          </div>
        </dl>
      </section>
    ) : null

  const form = (
    <form
      className={
        embedded
          ? 'modal modal-wide reason-prompt merge-sign-modal'
          : 'reason-prompt merge-sign-modal'
      }
      role={embedded ? 'dialog' : undefined}
      aria-modal={embedded ? true : undefined}
      aria-labelledby={titleId}
      aria-describedby={
        !success && !reviewing ? `${changeId} ${noticeId}` : changeId
      }
      onSubmit={onReview}
    >
      <h2 id={titleId} className="modal-title">
        {reviewing && !hashStale ? 'Electronic signature' : 'Sign merge request'}
      </h2>

      <div className="merge-sign-scroll">
      <section className="reason-prompt-change" aria-labelledby={changeId}>
        <h3 id={changeId} className="reason-prompt-heading">
          Change
        </h3>
        <p className="reason-prompt-summary">{changeSummary}</p>
        {preview.kind === 'ok' && !preview.data.validatedTarget ? (
          <p className="flash flash-warning" role="status">
            Target is not a validated branch; unsigned merge may be used instead.
          </p>
        ) : null}
        {!embedded && preview.kind === 'ok' ? (
          <p className="muted small">
            <Link
              to={`${base}/merge?base=${encodeURIComponent(preview.data.mergeRequest.targetBranch)}&head=${encodeURIComponent(preview.data.mergeRequest.sourceBranch)}`}
            >
              Compare on Merge
            </Link>
          </p>
        ) : null}
      </section>

      {!success && !reviewing ? bindingBlock : null}

      {!success &&
      !reviewing &&
      preview.kind === 'ok' &&
      preview.data.validatedTarget &&
      dispositionRowList.length > 0 ? (
        <DispositionTable
          rows={dispositionRowList}
          value={disposition}
          onChange={setDisposition}
          signer={{
            iss: preview.data.principal.iss,
            sub: preview.data.principal.sub,
          }}
          disabled={busy}
          lead="Choose Valid or Invalid for each commit. Defaults are Valid. You cannot merge commits you authored or co-authored into a validated branch."
        />
      ) : null}

      {hashStale ? (
        <div className="flash flash-error" role="alert">
          <h3 className="reason-prompt-heading">There is a problem</h3>
          <p>
            {mergeRefusalMessage(
              'binding_mismatch',
              'Content changed after display; signature invalidated',
            )}
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => setConfirmedHash(null)}
          >
            Review again
          </button>
        </div>
      ) : null}

      {!success && !reviewing ? (
        <>
          <label className="reason-prompt-label" htmlFor={reasonId}>
            Reason
            <textarea
              id={reasonId}
              ref={reasonRef}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={PLACEHOLDER}
              rows={4}
              required
              minLength={10}
              autoComplete="off"
              disabled={busy}
            />
          </label>
          <p id={noticeId} className="reason-prompt-notice muted small">
            {CEREMONY_NOTICE}
          </p>

          <label className="reason-prompt-label" htmlFor={ccId}>
            Change-control id
            <input
              id={ccId}
              type="text"
              value={changeControlId}
              onChange={(e) => setChangeControlId(e.target.value)}
              placeholder="CC-YYYYMMDD-xxxxxxxx"
              required
              minLength={3}
              maxLength={128}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              aria-describedby={`${ccId}-hint`}
            />
            <span id={`${ccId}-hint`} className="reason-prompt-field-hint muted small">
              {CHANGE_CONTROL_ID_HINT}
            </span>
          </label>
        </>
      ) : null}

      {!success && reviewing && !hashStale && preview.kind === 'ok' ? (
        <section className="reason-prompt-change" aria-labelledby={hashId}>
          <h3 id={hashId} className="reason-prompt-heading">
            Review before signing
          </h3>
          <dl className="merge-sign-facts">
            <div>
              <dt>Meaning</dt>
              <dd>
                <strong>Approved</strong>
                <span className="merge-sign-facts-sep" aria-hidden="true">
                  ·
                </span>
                <UserRef
                  author={`${preview.data.principal.iss}|${preview.data.principal.sub}`}
                  name={preview.data.principal.name}
                />
              </dd>
            </div>
            <div>
              <dt>Change-control</dt>
              <dd className="mono">{changeControlId.trim()}</dd>
            </div>
            <div>
              <dt>Heads</dt>
              <dd className="mono">
                {preview.data.mergeRequest.expectedSourceHead.slice(0, 8)}
                <span className="merge-sign-facts-sep" aria-hidden="true">
                  /
                </span>
                {preview.data.mergeRequest.expectedTargetHead.slice(0, 8)}
              </dd>
            </div>
            <div>
              <dt>Content hash</dt>
              <dd>
                <code className="inline-code merge-sign-hash">
                  {preview.data.hash}
                </code>
              </dd>
            </div>
            <div>
              <dt>Reason</dt>
              <dd>{reason}</dd>
            </div>
          </dl>
        </section>
      ) : null}

      {error && !hashStale ? (
        <div
          ref={errorRef}
          className="flash flash-error"
          role="alert"
          tabIndex={-1}
          aria-labelledby={errorTitleId}
          data-testid="merge-sign-error"
        >
          <h3 id={errorTitleId} className="reason-prompt-heading">
            There is a problem
          </h3>
          <p>{error}</p>
          {errorCode === 'restore_test_required' ? (
            <p className="muted small" style={{ marginTop: '0.35rem' }}>
              <Link to="/settings#restore-test">Open Settings → Restore test</Link>
            </p>
          ) : null}
        </div>
      ) : null}

      {success ? (
        <p className="flash flash-success" role="status">
          {success}
        </p>
      ) : null}
      </div>

      {!success ? (
        <div className="btn-row modal-actions merge-sign-actions">
          {reviewing && !hashStale ? (
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                setConfirmedHash(null)
                setError(null)
                setErrorCode(undefined)
              }}
            >
              Back
            </button>
          ) : null}
          {embedded && onDismiss ? (
            <button
              type="button"
              className="btn ghost"
              onClick={onDismiss}
              disabled={busy}
            >
              <ActionX size={14} aria-hidden="true" className="button-label-icon" />
              Cancel
            </button>
          ) : null}
          <div className="reason-prompt-actions-signer">
            {!reviewing ? (
              <button type="submit" className="btn primary" disabled={!canReview}>
                <ActionCheck size={14} aria-hidden="true" className="button-label-icon" />
                Review
              </button>
            ) : !hashStale ? (
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => void onSignAndComplete()}
              >
                <ActionCheck size={14} aria-hidden="true" className="button-label-icon" />
                {busy ? 'Signing…' : 'Sign and Merge'}
              </button>
            ) : null}
            {preview.kind === 'ok' ? (
              <>
                <span className="reason-prompt-actions-as">as</span>
                <UserRef
                  author={`${preview.data.principal.iss}|${preview.data.principal.sub}`}
                  name={preview.data.principal.name}
                />
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </form>
  )

  return (
    <>
      {challenge ? (
        <SigningChallengeInterstitial
          challenge={challenge}
          onDismiss={() => setChallenge(null)}
          onContinue={() => {
            if (!challenge.continueUrl) return
            stashMergeSignResume({
              path: pageResumePath(),
              mergeRequestId,
              ...(reason.trim()
                ? {
                    draftReason: reason.trim(),
                    draftChangeControlId: changeControlId.trim() || undefined,
                  }
                : {}),
            })
            continueToSigningReauth(challenge.continueUrl)
          }}
        />
      ) : null}

      {/* Match ReasonPromptProvider: hide the ceremony while a step-up/idle/MFA
          interstitial is up, otherwise the merge modal paints over it. */}
      {!challenge && embedded ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busy) onDismiss?.()
          }}
        >
          {preview.kind === 'ok' ? (
            form
          ) : (
            <div className="modal reason-prompt" role="status">
              <StateBlock
                loading={preview.kind === 'loading'}
                error={preview.kind === 'error' ? preview.message : null}
                onRetry={() => preview.reload()}
              >
                {null}
              </StateBlock>
            </div>
          )}
        </div>
      ) : null}

      {!challenge && !embedded ? (
        <StateBlock
          loading={preview.kind === 'loading'}
          error={preview.kind === 'error' ? preview.message : null}
          onRetry={() => preview.reload()}
        >
          {preview.kind === 'ok' ? form : null}
        </StateBlock>
      ) : null}
    </>
  )
}
