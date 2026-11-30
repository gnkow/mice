import { useEffect, useId, useMemo, useState } from 'react'
import { qcStatusLabel, type CommitQcStatus } from '../lib/commitQc'
import {
  MERGE_COMMIT_DISPOSITION_KEY,
  coerceDispositionForSigner,
  signerAuthoredCommit,
  sortDispositionRows,
  type DispositionCommitRow,
  type DispositionMap,
  type DispositionValue,
} from '../lib/disposition'
import { toAuthorKey } from '../lib/userRef'
import { formatRelativeTime } from '../lib/time'
import { usePrincipalProfiles } from './CommitEmail'
import { UserRef } from './UserRef'

type Props = {
  rows: DispositionCommitRow[]
  value: DispositionMap
  onChange: (next: DispositionMap) => void
  /** Current signer — Valid is disabled when they authored the row. */
  signer?: { iss: string; sub: string } | null
  disabled?: boolean
  /** Heading override (default: Commit Quality Control). */
  heading?: string
  /** Help text under the heading. */
  lead?: string
}

const DEFAULT_LEAD =
  'Choose Valid or Invalid for each commit. Defaults are Valid.'

const PAGE_SIZE = 5

/**
 * Per-commit Valid / Invalid picker for merge complete, mark-validated, and similar ceremonies.
 * Defaults come from the parent via `value` (typically all Valid).
 */
export function DispositionTable({
  rows,
  value,
  onChange,
  signer,
  disabled = false,
  heading = 'Commit Quality Control',
  lead = DEFAULT_LEAD,
}: Props) {
  const headingId = useId()
  const [page, setPage] = useState(0)

  const sorted = useMemo(() => sortDispositionRows(rows), [rows])
  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const visible =
    sorted.length <= PAGE_SIZE
      ? sorted
      : sorted.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  useEffect(() => {
    setPage(0)
  }, [rows])

  // Keep the map consistent with the self-Valid rule when signer/rows change.
  useEffect(() => {
    if (!signer || rows.length === 0) return
    const coerced = coerceDispositionForSigner(value, rows, signer)
    const changed = rows.some((r) => coerced[r.id] !== value[r.id])
    if (changed) onChange(coerced)
    // Only re-coerce when authorship constraints change, not on every parent keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signer?.iss, signer?.sub, rows.map((r) => `${r.id}:${r.author}`).join('|')])

  const authors = useMemo(
    () =>
      [...new Set(sorted.map((r) => r.author).filter(Boolean).map((a) => toAuthorKey(a)))],
    [sorted],
  )
  const profiles = usePrincipalProfiles(authors)

  if (rows.length === 0) return null

  function setOne(id: string, next: DispositionValue) {
    if (disabled) return
    onChange({ ...value, [id]: next })
  }

  return (
    <section
      className="disposition-table-section"
      aria-labelledby={headingId}
      data-testid="disposition-table"
    >
      <h3 id={headingId} className="reason-prompt-heading">
        {heading}
      </h3>
      <p className="muted small disposition-table-lead">{lead}</p>
      <div className="disposition-table-scroll">
        <table className="file-table disposition-table">
          <thead>
            <tr>
              <th scope="col">Commit</th>
              <th scope="col">Current</th>
              <th scope="col">Mark as</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => {
              const authored = signerAuthoredCommit(signer, row.author)
              const selected = value[row.id] ?? 'valid'
              const validBlocked = authored && selected !== 'invalid'
              const isMerge =
                row.isMergeCommit || row.id === MERGE_COMMIT_DISPOSITION_KEY
              const shortId = isMerge ? 'merge' : row.id.slice(0, 7)
              return (
                <tr
                  key={row.id}
                  data-testid={isMerge ? 'disposition-row-merge' : 'disposition-row'}
                >
                  <td>
                    <div className="disposition-commit-main">
                      {isMerge || !row.author.trim() ? (
                        <span
                          className="disposition-commit-avatar muted"
                          aria-hidden="true"
                        >
                          M
                        </span>
                      ) : (
                        <UserRef
                          author={row.author}
                          storedEmail={row.email}
                          profiles={profiles}
                          interactive={false}
                        />
                      )}
                      <div className="disposition-commit-body">
                        <span className="disposition-commit-msg">
                          {isMerge
                            ? 'Merge commit (created on complete)'
                            : row.message || '(no message)'}
                        </span>
                        <span className="disposition-commit-meta muted small">
                          {row.timestamp ? (
                            <time
                              dateTime={row.timestamp}
                              title={new Date(row.timestamp).toLocaleString()}
                            >
                              {formatRelativeTime(row.timestamp)}
                            </time>
                          ) : isMerge ? (
                            <span>Pending</span>
                          ) : null}
                          <span className="disposition-commit-sha mono" title={row.id}>
                            {shortId}
                          </span>
                        </span>
                      </div>
                    </div>
                  </td>
                  <td className="muted small disposition-row-current">
                    {isMerge
                      ? '—'
                      : qcStatusLabel(row.currentQc as CommitQcStatus | undefined)}
                  </td>
                  <td>
                    <fieldset className="disposition-radios" disabled={disabled}>
                      <legend className="visually-hidden">
                        Mark QC for {shortId}
                      </legend>
                      <label className="disposition-radio">
                        <input
                          type="radio"
                          name={`disposition-${row.id}`}
                          checked={selected === 'valid'}
                          disabled={disabled || authored}
                          onChange={() => setOne(row.id, 'valid')}
                          data-testid={`disposition-valid-${row.id.slice(0, 8)}`}
                        />
                        Valid
                      </label>
                      <label className="disposition-radio">
                        <input
                          type="radio"
                          name={`disposition-${row.id}`}
                          checked={selected === 'invalid'}
                          disabled={disabled}
                          onChange={() => setOne(row.id, 'invalid')}
                          data-testid={`disposition-invalid-${row.id.slice(0, 8)}`}
                        />
                        Invalid
                      </label>
                    </fieldset>
                    {authored ? (
                      <p className="muted small disposition-author-note">
                        {validBlocked
                          ? 'You authored this — Valid disabled; choose Invalid or another signer.'
                          : 'You authored this — Valid disabled.'}
                      </p>
                    ) : null}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {sorted.length > PAGE_SIZE ? (
        <div
          className="disposition-pager"
          role="navigation"
          aria-label="Commit QC pages"
        >
          <button
            type="button"
            className="btn ghost small"
            disabled={safePage === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            Prev
          </button>
          <span className="muted small disposition-pager-status">
            {safePage + 1} / {totalPages}
          </span>
          <button
            type="button"
            className="btn ghost small"
            disabled={safePage >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
          >
            Next
          </button>
        </div>
      ) : null}
    </section>
  )
}
