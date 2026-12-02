/**
 * Deep module: disk-backed prepared export store (#182 / Q20).
 *
 * Artifacts live under `${AUTH_DATA_DIR}/exports/`. Metadata tracks prepare
 * progress so clients can poll; Range downloads read the finished file.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { env } from '../../shared/index.js'

export type PreparedExportStoreKey = {
  namespace: string
  repo: string
  pin: string
  root: string
  manifestDigest: string
}

export type PreparedExportStatus =
  | 'queued'
  | 'preparing'
  | 'ready'
  | 'failed'
  | 'expired'

export type PreparedExportRecord = {
  id: string
  key: string
  namespace: string
  repo: string
  pin: string
  root: string
  manifestDigest: string
  status: PreparedExportStatus
  bytesDone: number
  bytesTotal: number | null
  filePath: string | null
  sizeBytes: number | null
  error: string | null
  createdAt: number
  expiresAt: number
  fromBranch?: string
}

type Internal = PreparedExportRecord & {
  inflight?: Promise<void>
}

const DEFAULT_TTL_MS = 60 * 60 * 1000
const DEFAULT_MAX_ENTRIES = 32

const byId = new Map<string, Internal>()
const byKey = new Map<string, string>()
let ttlMs = DEFAULT_TTL_MS
let maxEntries = DEFAULT_MAX_ENTRIES
let nowFn: () => number = () => Date.now()
let rootOverride: string | null = null
let sweeper: ReturnType<typeof setInterval> | null = null

export function preparedExportStoreKey(input: PreparedExportStoreKey): string {
  const root = input.root.replace(/^\/+|\/+$/g, '')
  return `${input.namespace}/${input.repo}/${input.pin}/${root}|${input.manifestDigest}`
}

function exportsRoot(): string {
  if (rootOverride) return rootOverride
  return join(env.dataDir, 'exports')
}

function fileNameForKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 40)
}

export function ensureExportsDir(): string {
  const dir = exportsRoot()
  mkdirSync(dir, { recursive: true })
  return dir
}

function persistMeta(rec: PreparedExportRecord): void {
  const dir = ensureExportsDir()
  writeFileSync(join(dir, `${fileNameForKey(rec.key)}.meta.json`), JSON.stringify(rec), 'utf8')
}

function touch(rec: Internal): void {
  byId.set(rec.id, rec)
  byKey.set(rec.key, rec.id)
  persistMeta(rec)
}

function isExpired(rec: PreparedExportRecord, now = nowFn()): boolean {
  return rec.expiresAt <= now
}

function dropFilesForKey(key: string): void {
  const dir = exportsRoot()
  const base = fileNameForKey(key)
  for (const suffix of ['.zip', '.part', '.payload', '.meta.json']) {
    try {
      rmSync(join(dir, `${base}${suffix}`), { force: true })
    } catch {
      /* ignore */
    }
  }
}

function dropRecord(rec: Internal): void {
  byId.delete(rec.id)
  if (byKey.get(rec.key) === rec.id) byKey.delete(rec.key)
  dropFilesForKey(rec.key)
}

export function sweepPreparedExports(): void {
  const now = nowFn()
  for (const rec of [...byId.values()]) {
    if (isExpired(rec, now) && rec.status !== 'preparing' && rec.status !== 'queued') {
      dropRecord(rec)
    }
  }
  if (byId.size <= maxEntries) return
  const ready = [...byId.values()]
    .filter((r) => r.status === 'ready')
    .sort((a, b) => a.expiresAt - b.expiresAt)
  while (byId.size > maxEntries && ready.length > 0) {
    dropRecord(ready.shift()!)
  }
}

export function startPreparedExportSweeper(intervalMs = 60_000): () => void {
  if (sweeper) clearInterval(sweeper)
  sweeper = setInterval(() => {
    try {
      sweepPreparedExports()
    } catch (err) {
      console.error('[mice-auth] prepared export sweep failed', err)
    }
  }, intervalMs)
  sweeper.unref?.()
  return () => {
    if (sweeper) clearInterval(sweeper)
    sweeper = null
  }
}

/** Boot: reload ready metas; drop stale/in-progress leftovers. */
export function recoverPreparedExportsFromDisk(): void {
  const dir = ensureExportsDir()
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue
    const metaPath = join(dir, name)
    try {
      const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as PreparedExportRecord
      if (isExpired(raw) || raw.status === 'preparing' || raw.status === 'queued') {
        dropFilesForKey(raw.key)
        continue
      }
      if (raw.status === 'ready' && raw.filePath && existsSync(raw.filePath)) {
        const rec: Internal = { ...raw }
        byId.set(rec.id, rec)
        byKey.set(rec.key, rec.id)
      } else {
        dropFilesForKey(raw.key)
      }
    } catch {
      try {
        rmSync(metaPath, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

function publicRecord(rec: Internal): PreparedExportRecord {
  const { inflight: _i, ...rest } = rec
  return { ...rest }
}

export function getPreparedExportById(id: string): PreparedExportRecord | null {
  sweepPreparedExports()
  const rec = byId.get(id)
  if (!rec) return null
  if (isExpired(rec) && rec.status !== 'preparing') {
    dropRecord(rec)
    return null
  }
  return publicRecord(rec)
}

export function getPreparedExportByKey(key: string): PreparedExportRecord | null {
  const id = byKey.get(key)
  if (!id) return null
  return getPreparedExportById(id)
}

export function artifactPathsForKey(key: string): {
  zip: string
  part: string
  payload: string
  meta: string
} {
  const dir = ensureExportsDir()
  const base = fileNameForKey(key)
  return {
    zip: join(dir, `${base}.zip`),
    part: join(dir, `${base}.part`),
    payload: join(dir, `${base}.payload`),
    meta: join(dir, `${base}.meta.json`),
  }
}

export function beginPreparedExport(input: {
  key: PreparedExportStoreKey
  fromBranch?: string
  bytesTotal?: number | null
}): PreparedExportRecord {
  sweepPreparedExports()
  const key = preparedExportStoreKey(input.key)
  const existingId = byKey.get(key)
  if (existingId) {
    const existing = byId.get(existingId)
    if (
      existing &&
      !isExpired(existing) &&
      (existing.status === 'ready' ||
        existing.status === 'preparing' ||
        existing.status === 'queued')
    ) {
      return publicRecord(existing)
    }
  }
  const paths = artifactPathsForKey(key)
  dropFilesForKey(key)
  const now = nowFn()
  const rec: Internal = {
    id: randomUUID(),
    key,
    namespace: input.key.namespace,
    repo: input.key.repo,
    pin: input.key.pin,
    root: input.key.root.replace(/^\/+|\/+$/g, ''),
    manifestDigest: input.key.manifestDigest,
    status: 'queued',
    bytesDone: 0,
    bytesTotal: input.bytesTotal ?? null,
    filePath: null,
    sizeBytes: null,
    error: null,
    createdAt: now,
    expiresAt: now + ttlMs,
    ...(input.fromBranch ? { fromBranch: input.fromBranch } : {}),
  }
  void paths
  touch(rec)
  return publicRecord(rec)
}

export function updatePreparedExport(
  id: string,
  patch: Partial<
    Pick<
      PreparedExportRecord,
      | 'status'
      | 'bytesDone'
      | 'bytesTotal'
      | 'filePath'
      | 'sizeBytes'
      | 'error'
      | 'expiresAt'
    >
  >,
): PreparedExportRecord | null {
  const rec = byId.get(id)
  if (!rec) return null
  Object.assign(rec, patch)
  if (patch.status === 'ready' || patch.status === 'failed') {
    rec.expiresAt = nowFn() + ttlMs
  }
  touch(rec)
  return publicRecord(rec)
}

export function runPreparedExportPrepare(
  id: string,
  work: () => Promise<void>,
): Promise<void> {
  const rec = byId.get(id)
  if (!rec) return Promise.reject(new Error('prepared export not found'))
  if (rec.inflight) return rec.inflight
  if (rec.status === 'ready') return Promise.resolve()
  const p = (async () => {
    try {
      updatePreparedExport(id, { status: 'preparing', error: null })
      await work()
    } catch (err) {
      updatePreparedExport(id, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    } finally {
      const cur = byId.get(id)
      if (cur) delete cur.inflight
    }
  })()
  rec.inflight = p
  return p
}

export function openPreparedExportStream(
  id: string,
  start: number,
  end: number,
): { stream: ReturnType<typeof createReadStream>; size: number } | null {
  const rec = byId.get(id)
  if (!rec || rec.status !== 'ready' || !rec.filePath) return null
  if (!existsSync(rec.filePath)) return null
  const size = rec.sizeBytes ?? statSync(rec.filePath).size
  return {
    stream: createReadStream(rec.filePath, { start, end }),
    size,
  }
}

export function findReadyPreparedExport(key: string): PreparedExportRecord | null {
  const rec = getPreparedExportByKey(key)
  if (!rec || rec.status !== 'ready' || !rec.filePath) return null
  if (!existsSync(rec.filePath)) return null
  return rec
}

export function resetPreparedExportStore(opts?: {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
  rootDir?: string
}): void {
  for (const rec of [...byId.values()]) dropRecord(rec)
  byId.clear()
  byKey.clear()
  ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS
  maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES
  nowFn = opts?.now ?? (() => Date.now())
  if (opts?.rootDir) {
    rootOverride = opts.rootDir
    mkdirSync(opts.rootDir, { recursive: true })
  } else {
    rootOverride = null
  }
}
