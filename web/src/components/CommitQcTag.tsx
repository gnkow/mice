import {
  qcStatusPillLabel,
  type CommitQcStatus,
} from '../lib/commitQc'

type Props = {
  status?: CommitQcStatus
  /** Commit itself is Invalid (overrides status pill). */
  invalid?: boolean
  /** Not Invalid but descends from one in the current view. */
  descendsFromInvalid?: boolean
}

/** Compact QC disposition tag for history / browse / lineage. */
export function CommitQcTag({
  status,
  invalid,
  descendsFromInvalid,
}: Props) {
  if (invalid) {
    return (
      <span className="ns-tag ns-tag-warn" data-testid="commit-qc-invalid">
        QC Invalid
      </span>
    )
  }
  if (descendsFromInvalid) {
    return (
      <span className="ns-tag ns-tag-muted" data-testid="commit-qc-descendant">
        Descends from Invalid
      </span>
    )
  }
  if (!status) return null
  return (
    <span
      className={
        status === 'valid'
          ? 'ns-tag ns-tag-accent'
          : status === 'invalid'
            ? 'ns-tag ns-tag-warn'
            : 'ns-tag ns-tag-muted'
      }
      data-testid={`commit-qc-${status}`}
    >
      {qcStatusPillLabel(status)}
    </span>
  )
}
