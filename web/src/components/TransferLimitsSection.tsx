import { HardDrive, RotateCcw as ActionReset, Save as ActionSave } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useAsync } from '../hooks/useAsync'
import {
  fetchTransferLimits,
  resetTransferLimitsDefaults,
  saveTransferLimits,
  type TransferLimitsResponse,
} from '../lib/authzApi'
import {
  bytesToDisplay,
  displayToBytes,
  parseConcurrentField,
  preferUnit,
  type ByteUnit,
} from '../lib/transferLimits'

type Scope = 'namespace' | 'repository'

type ByteFieldKey =
  | 'nsStorageQuotaBytes'
  | 'repoStorageQuotaBytes'
  | 'nsMaxUploadBytes'
  | 'repoMaxUploadBytes'

const SCOPES: { id: Scope; label: string }[] = [
  { id: 'namespace', label: 'Namespace' },
  { id: 'repository', label: 'Repository' },
]

function tabId(scope: Scope) {
  return `transfer-limits-tab-${scope}`
}

function panelId(scope: Scope) {
  return `transfer-limits-panel-${scope}`
}

/** Instance admin: NS/REPO upload storage, size, and concurrent session caps (#183). */
export function TransferLimitsSection() {
  const state = useAsync((signal) => fetchTransferLimits(signal), [])
  const [scope, setScope] = useState<Scope>('namespace')
  const [nsStorage, setNsStorage] = useState('')
  const [repoStorage, setRepoStorage] = useState('')
  const [nsMaxUpload, setNsMaxUpload] = useState('')
  const [repoMaxUpload, setRepoMaxUpload] = useState('')
  const [nsConcurrent, setNsConcurrent] = useState('5')
  const [repoConcurrent, setRepoConcurrent] = useState('5')
  const [units, setUnits] = useState<Record<ByteFieldKey, ByteUnit>>({
    nsStorageQuotaBytes: 'GiB',
    repoStorageQuotaBytes: 'GiB',
    nsMaxUploadBytes: 'GiB',
    repoMaxUploadBytes: 'GiB',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [usingDefaults, setUsingDefaults] = useState(true)

  const loaded = state.kind === 'ok' ? state.data : null

  function applyLoaded(data: TransferLimitsResponse) {
    const nextUnits: Record<ByteFieldKey, ByteUnit> = {
      nsStorageQuotaBytes: preferUnit(data.nsStorageQuotaBytes),
      repoStorageQuotaBytes: preferUnit(data.repoStorageQuotaBytes),
      nsMaxUploadBytes: preferUnit(data.nsMaxUploadBytes),
      repoMaxUploadBytes: preferUnit(data.repoMaxUploadBytes),
    }
    setUnits(nextUnits)
    setNsStorage(bytesToDisplay(data.nsStorageQuotaBytes, nextUnits.nsStorageQuotaBytes))
    setRepoStorage(bytesToDisplay(data.repoStorageQuotaBytes, nextUnits.repoStorageQuotaBytes))
    setNsMaxUpload(bytesToDisplay(data.nsMaxUploadBytes, nextUnits.nsMaxUploadBytes))
    setRepoMaxUpload(bytesToDisplay(data.repoMaxUploadBytes, nextUnits.repoMaxUploadBytes))
    setNsConcurrent(String(data.nsMaxConcurrentUploads))
    setRepoConcurrent(String(data.repoMaxConcurrentUploads))
    setUsingDefaults(data.usingDefaults)
  }

  useEffect(() => {
    if (!loaded) return
    applyLoaded(loaded)
  }, [loaded])

  const storageKey: ByteFieldKey =
    scope === 'namespace' ? 'nsStorageQuotaBytes' : 'repoStorageQuotaBytes'
  const maxUploadKey: ByteFieldKey =
    scope === 'namespace' ? 'nsMaxUploadBytes' : 'repoMaxUploadBytes'
  const storageValue = scope === 'namespace' ? nsStorage : repoStorage
  const maxUploadValue = scope === 'namespace' ? nsMaxUpload : repoMaxUpload
  const concurrentValue = scope === 'namespace' ? nsConcurrent : repoConcurrent
  const setStorageValue = scope === 'namespace' ? setNsStorage : setRepoStorage
  const setMaxUploadValue = scope === 'namespace' ? setNsMaxUpload : setRepoMaxUpload
  const setConcurrentValue = scope === 'namespace' ? setNsConcurrent : setRepoConcurrent

  function renderByteField(input: {
    fieldKey: ByteFieldKey
    label: string
    hint: string
    value: string
    setValue: (v: string) => void
  }) {
    return (
      <label className="ns-settings-field transfer-limits-field">
        <span className="ns-settings-label">{input.label}</span>
        <span className="muted small">{input.hint}</span>
        <div className="transfer-limits-value-row">
          <input
            type="text"
            inputMode="numeric"
            value={input.value}
            onChange={(ev) => {
              input.setValue(ev.target.value)
              setSaved(false)
            }}
            placeholder="Unlimited"
            aria-label={input.label}
          />
          <select
            value={units[input.fieldKey]}
            aria-label={`${input.label} unit`}
            onChange={(ev) => {
              const next = ev.target.value as ByteUnit
              const currentBytes = displayToBytes(input.value, units[input.fieldKey])
              setUnits((u) => ({ ...u, [input.fieldKey]: next }))
              if (currentBytes.ok) {
                input.setValue(bytesToDisplay(currentBytes.bytes, next))
              }
              setSaved(false)
            }}
          >
            <option value="B">B</option>
            <option value="MiB">MiB</option>
            <option value="GiB">GiB</option>
          </select>
        </div>
      </label>
    )
  }

  async function onSave(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setSaved(false)

    const pairs: { key: ByteFieldKey; raw: string }[] = [
      { key: 'nsStorageQuotaBytes', raw: nsStorage },
      { key: 'repoStorageQuotaBytes', raw: repoStorage },
      { key: 'nsMaxUploadBytes', raw: nsMaxUpload },
      { key: 'repoMaxUploadBytes', raw: repoMaxUpload },
    ]
    const bytes: Partial<Record<ByteFieldKey, number | null>> = {}
    for (const { key, raw } of pairs) {
      const parsed = displayToBytes(raw, units[key])
      if (!parsed.ok) {
        setError(parsed.error)
        return
      }
      bytes[key] = parsed.bytes
    }
    const nsC = parseConcurrentField(nsConcurrent)
    if (!nsC.ok) {
      setError(nsC.error)
      return
    }
    const repoC = parseConcurrentField(repoConcurrent)
    if (!repoC.ok) {
      setError(repoC.error)
      return
    }
    setSaving(true)
    try {
      const next = await saveTransferLimits({
        nsStorageQuotaBytes: bytes.nsStorageQuotaBytes ?? null,
        repoStorageQuotaBytes: bytes.repoStorageQuotaBytes ?? null,
        nsMaxUploadBytes: bytes.nsMaxUploadBytes ?? null,
        repoMaxUploadBytes: bytes.repoMaxUploadBytes ?? null,
        nsMaxConcurrentUploads: nsC.value,
        repoMaxConcurrentUploads: repoC.value,
      })
      applyLoaded(next)
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save transfer limits')
    } finally {
      setSaving(false)
    }
  }

  async function onReset() {
    setError(null)
    setSaved(false)
    setSaving(true)
    try {
      const next = await resetTransferLimitsDefaults()
      applyLoaded(next)
      setSaved(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset transfer limits')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section id="transfer-limits" className="settings-section" aria-labelledby="transfer-limits-heading">
      <div className="ns-settings-section-head">
        <div>
          <h2 id="transfer-limits-heading">
            <HardDrive size={18} className="button-label-icon" aria-hidden="true" />
            Upload limits
          </h2>
          <p className="muted small">
            Defaults for chunked uploads. Empty size fields mean unlimited; 0 blocks. When both
            namespace and repository caps are set, the tighter limit wins.
          </p>
        </div>
      </div>

      {state.kind === 'loading' && <p className="muted small">Loading…</p>}
      {state.kind === 'error' && (
        <p className="flash flash-error" role="alert">
          Could not load upload limits.
        </p>
      )}
      {state.kind === 'ok' && (
        <form className="ns-member-form transfer-limits-form" onSubmit={onSave}>
          <div className="tab-bar transfer-limits-tabs" role="tablist" aria-label="Upload limit scope">
            {SCOPES.map((s) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                id={tabId(s.id)}
                aria-selected={scope === s.id}
                aria-controls={panelId(s.id)}
                className={scope === s.id ? 'active' : ''}
                onClick={() => setScope(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            id={panelId(scope)}
            aria-labelledby={tabId(scope)}
            className="transfer-limits-panel"
          >
            {renderByteField({
              fieldKey: storageKey,
              label: 'Storage quota',
              hint: 'Cap on stored bytes (open reservations plus completed uploads).',
              value: storageValue,
              setValue: setStorageValue,
            })}
            {renderByteField({
              fieldKey: maxUploadKey,
              label: 'Max upload size',
              hint: 'Cap on the declared size of a single upload create.',
              value: maxUploadValue,
              setValue: setMaxUploadValue,
            })}
            <label className="ns-settings-field transfer-limits-field">
              <span className="ns-settings-label">Concurrent uploads</span>
              <span className="muted small">
                Open create→complete sessions at once (default 5; 0 blocks).
              </span>
              <input
                type="number"
                min={0}
                step={1}
                value={concurrentValue}
                onChange={(ev) => {
                  setConcurrentValue(ev.target.value)
                  setSaved(false)
                }}
                aria-label="Concurrent uploads"
              />
            </label>
          </div>

          {error && (
            <p className="flash flash-error" role="alert">
              {error}
            </p>
          )}
          {saved && !error && (
            <p className="flash flash-success" role="status">
              Saved{usingDefaults ? ' — product defaults' : ''} (both scopes).
            </p>
          )}

          <div className="btn-row ns-settings-actions">
            <button type="submit" className="btn primary" disabled={saving}>
              <ActionSave size={14} aria-hidden="true" className="button-label-icon" />
              Save
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={saving || usingDefaults}
              onClick={() => void onReset()}
            >
              <ActionReset size={14} aria-hidden="true" className="button-label-icon" />
              Reset to defaults
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
