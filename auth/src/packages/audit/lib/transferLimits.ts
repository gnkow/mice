/**
 * Deep module: instance transfer-limit Settings (#183, #174).
 *
 * Postgres singleton is the only runtime source. Env seeds the row once on first
 * read; reset restores product defaults (not live env).
 */

import { eq } from 'drizzle-orm'
import { getDb } from '../../../db/database.js'
import { uploadTransferLimits } from '../../../db/schema.js'

const ROW_ID = 'instance'
export const DEFAULT_MAX_CONCURRENT_UPLOADS = 5

/** Product defaults for zip unpack caps (#174) — keep in sync with proxy DEFAULT_ZIP_UNPACK_LIMITS. */
export const DEFAULT_ZIP_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024
export const DEFAULT_ZIP_MAX_RATIO = 100
export const DEFAULT_ZIP_MAX_ENTRIES = 10_000
export const DEFAULT_ZIP_MAX_DEPTH = 32

export type TransferLimits = {
  nsStorageQuotaBytes: number | null
  repoStorageQuotaBytes: number | null
  nsMaxConcurrentUploads: number
  repoMaxConcurrentUploads: number
  nsMaxUploadBytes: number | null
  repoMaxUploadBytes: number | null
  zipMaxUncompressedBytes: number
  zipMaxRatio: number
  zipMaxEntries: number
  zipMaxDepth: number
  updatedAt: string
  /** True when values match product defaults (not env-seeded values). */
  usingDefaults: boolean
}

export type TransferLimitsPatch = {
  nsStorageQuotaBytes?: number | null
  repoStorageQuotaBytes?: number | null
  nsMaxConcurrentUploads?: number
  repoMaxConcurrentUploads?: number
  nsMaxUploadBytes?: number | null
  repoMaxUploadBytes?: number | null
  zipMaxUncompressedBytes?: number
  zipMaxRatio?: number
  zipMaxEntries?: number
  zipMaxDepth?: number
}

/** Product defaults after reset (unlimited sizes, concurrent 5, zip unpack caps). */
export function productDefaultTransferLimits(): Omit<TransferLimits, 'updatedAt' | 'usingDefaults'> {
  return {
    nsStorageQuotaBytes: null,
    repoStorageQuotaBytes: null,
    nsMaxConcurrentUploads: DEFAULT_MAX_CONCURRENT_UPLOADS,
    repoMaxConcurrentUploads: DEFAULT_MAX_CONCURRENT_UPLOADS,
    nsMaxUploadBytes: null,
    repoMaxUploadBytes: null,
    zipMaxUncompressedBytes: DEFAULT_ZIP_MAX_UNCOMPRESSED_BYTES,
    zipMaxRatio: DEFAULT_ZIP_MAX_RATIO,
    zipMaxEntries: DEFAULT_ZIP_MAX_ENTRIES,
    zipMaxDepth: DEFAULT_ZIP_MAX_DEPTH,
  }
}

/** Parse optional byte limit from env: empty → unlimited; invalid → unlimited. */
export function parseOptionalByteEnv(raw: string | undefined): number | null {
  if (raw == null || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)) {
    return null
  }
  return n
}

/** Parse concurrent env: empty/invalid → product default. */
export function parseConcurrentEnv(
  raw: string | undefined,
  fallback: number = DEFAULT_MAX_CONCURRENT_UPLOADS,
): number {
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)) {
    return fallback
  }
  return n
}

/** Parse positive int env (zip unpack caps): empty/invalid → fallback. */
export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || !Number.isSafeInteger(n)) {
    return fallback
  }
  return n
}

/** Install-time seed from env (first row only). */
export function seedTransferLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Omit<TransferLimits, 'updatedAt' | 'usingDefaults'> {
  return {
    nsStorageQuotaBytes: parseOptionalByteEnv(env.NS_STORAGE_QUOTA_BYTES),
    repoStorageQuotaBytes: parseOptionalByteEnv(env.REPO_STORAGE_QUOTA_BYTES),
    nsMaxConcurrentUploads: parseConcurrentEnv(env.NS_MAX_CONCURRENT_UPLOADS),
    repoMaxConcurrentUploads: parseConcurrentEnv(env.REPO_MAX_CONCURRENT_UPLOADS),
    nsMaxUploadBytes: parseOptionalByteEnv(env.NS_MAX_UPLOAD_BYTES),
    repoMaxUploadBytes: parseOptionalByteEnv(env.REPO_MAX_UPLOAD_BYTES),
    zipMaxUncompressedBytes: parsePositiveIntEnv(
      env.TRANSFER_ZIP_MAX_UNCOMPRESSED_BYTES,
      DEFAULT_ZIP_MAX_UNCOMPRESSED_BYTES,
    ),
    zipMaxRatio: parsePositiveIntEnv(env.TRANSFER_ZIP_MAX_RATIO, DEFAULT_ZIP_MAX_RATIO),
    zipMaxEntries: parsePositiveIntEnv(env.TRANSFER_ZIP_MAX_ENTRIES, DEFAULT_ZIP_MAX_ENTRIES),
    zipMaxDepth: parsePositiveIntEnv(env.TRANSFER_ZIP_MAX_DEPTH, DEFAULT_ZIP_MAX_DEPTH),
  }
}

function sameLimits(
  a: Omit<TransferLimits, 'updatedAt' | 'usingDefaults'>,
  b: Omit<TransferLimits, 'updatedAt' | 'usingDefaults'>,
): boolean {
  return (
    a.nsStorageQuotaBytes === b.nsStorageQuotaBytes &&
    a.repoStorageQuotaBytes === b.repoStorageQuotaBytes &&
    a.nsMaxConcurrentUploads === b.nsMaxConcurrentUploads &&
    a.repoMaxConcurrentUploads === b.repoMaxConcurrentUploads &&
    a.nsMaxUploadBytes === b.nsMaxUploadBytes &&
    a.repoMaxUploadBytes === b.repoMaxUploadBytes &&
    a.zipMaxUncompressedBytes === b.zipMaxUncompressedBytes &&
    a.zipMaxRatio === b.zipMaxRatio &&
    a.zipMaxEntries === b.zipMaxEntries &&
    a.zipMaxDepth === b.zipMaxDepth
  )
}

function fromRow(row: typeof uploadTransferLimits.$inferSelect): TransferLimits {
  const values = {
    nsStorageQuotaBytes: row.nsStorageQuotaBytes ?? null,
    repoStorageQuotaBytes: row.repoStorageQuotaBytes ?? null,
    nsMaxConcurrentUploads: row.nsMaxConcurrentUploads,
    repoMaxConcurrentUploads: row.repoMaxConcurrentUploads,
    nsMaxUploadBytes: row.nsMaxUploadBytes ?? null,
    repoMaxUploadBytes: row.repoMaxUploadBytes ?? null,
    zipMaxUncompressedBytes: row.zipMaxUncompressedBytes,
    zipMaxRatio: row.zipMaxRatio,
    zipMaxEntries: row.zipMaxEntries,
    zipMaxDepth: row.zipMaxDepth,
  }
  return {
    ...values,
    updatedAt: row.updatedAt.toISOString(),
    usingDefaults: sameLimits(values, productDefaultTransferLimits()),
  }
}

async function persist(
  values: Omit<TransferLimits, 'updatedAt' | 'usingDefaults'>,
): Promise<TransferLimits> {
  const now = new Date()
  await getDb()
    .insert(uploadTransferLimits)
    .values({
      id: ROW_ID,
      ...values,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: uploadTransferLimits.id,
      set: { ...values, updatedAt: now },
    })
  return {
    ...values,
    updatedAt: now.toISOString(),
    usingDefaults: sameLimits(values, productDefaultTransferLimits()),
  }
}

/** Runtime limits: seed from env on first miss. */
export async function getTransferLimits(): Promise<TransferLimits> {
  const [row] = await getDb()
    .select()
    .from(uploadTransferLimits)
    .where(eq(uploadTransferLimits.id, ROW_ID))
    .limit(1)
  if (!row) return persist(seedTransferLimitsFromEnv())
  return fromRow(row)
}

/** Normalize a byte field: null unlimited; integer ≥ 0. */
export function normalizeOptionalBytes(
  raw: unknown,
  field: string,
): number | null | { error: string } {
  if (raw === undefined) return { error: `${field} required` }
  if (raw === null) return null
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
    return { error: `${field} must be null or a non-negative integer` }
  }
  return raw
}

export function normalizeConcurrent(
  raw: unknown,
  field: string,
): number | { error: string } {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
    return { error: `${field} must be a non-negative integer` }
  }
  return raw
}

/** Positive integer ≥ 1 (zip unpack caps). */
export function normalizePositiveInt(
  raw: unknown,
  field: string,
): number | { error: string } {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || !Number.isSafeInteger(raw)) {
    return { error: `${field} must be a positive integer` }
  }
  return raw
}

/** Validate and apply a full Settings body. */
export function normalizeTransferLimitsBody(
  body: unknown,
): Omit<TransferLimits, 'updatedAt' | 'usingDefaults'> | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object' }
  }
  const raw = body as Record<string, unknown>
  const nsStorageQuotaBytes = normalizeOptionalBytes(raw.nsStorageQuotaBytes, 'nsStorageQuotaBytes')
  if (typeof nsStorageQuotaBytes === 'object' && nsStorageQuotaBytes && 'error' in nsStorageQuotaBytes) {
    return nsStorageQuotaBytes
  }
  const repoStorageQuotaBytes = normalizeOptionalBytes(
    raw.repoStorageQuotaBytes,
    'repoStorageQuotaBytes',
  )
  if (
    typeof repoStorageQuotaBytes === 'object' &&
    repoStorageQuotaBytes &&
    'error' in repoStorageQuotaBytes
  ) {
    return repoStorageQuotaBytes
  }
  const nsMaxUploadBytes = normalizeOptionalBytes(raw.nsMaxUploadBytes, 'nsMaxUploadBytes')
  if (typeof nsMaxUploadBytes === 'object' && nsMaxUploadBytes && 'error' in nsMaxUploadBytes) {
    return nsMaxUploadBytes
  }
  const repoMaxUploadBytes = normalizeOptionalBytes(raw.repoMaxUploadBytes, 'repoMaxUploadBytes')
  if (typeof repoMaxUploadBytes === 'object' && repoMaxUploadBytes && 'error' in repoMaxUploadBytes) {
    return repoMaxUploadBytes
  }
  const nsMaxConcurrentUploads = normalizeConcurrent(
    raw.nsMaxConcurrentUploads,
    'nsMaxConcurrentUploads',
  )
  if (typeof nsMaxConcurrentUploads === 'object') return nsMaxConcurrentUploads
  const repoMaxConcurrentUploads = normalizeConcurrent(
    raw.repoMaxConcurrentUploads,
    'repoMaxConcurrentUploads',
  )
  if (typeof repoMaxConcurrentUploads === 'object') return repoMaxConcurrentUploads

  const zipMaxUncompressedBytes = normalizePositiveInt(
    raw.zipMaxUncompressedBytes,
    'zipMaxUncompressedBytes',
  )
  if (typeof zipMaxUncompressedBytes === 'object') return zipMaxUncompressedBytes
  const zipMaxRatio = normalizePositiveInt(raw.zipMaxRatio, 'zipMaxRatio')
  if (typeof zipMaxRatio === 'object') return zipMaxRatio
  const zipMaxEntries = normalizePositiveInt(raw.zipMaxEntries, 'zipMaxEntries')
  if (typeof zipMaxEntries === 'object') return zipMaxEntries
  const zipMaxDepth = normalizePositiveInt(raw.zipMaxDepth, 'zipMaxDepth')
  if (typeof zipMaxDepth === 'object') return zipMaxDepth

  return {
    nsStorageQuotaBytes: nsStorageQuotaBytes as number | null,
    repoStorageQuotaBytes: repoStorageQuotaBytes as number | null,
    nsMaxConcurrentUploads,
    repoMaxConcurrentUploads,
    nsMaxUploadBytes: nsMaxUploadBytes as number | null,
    repoMaxUploadBytes: repoMaxUploadBytes as number | null,
    zipMaxUncompressedBytes,
    zipMaxRatio,
    zipMaxEntries,
    zipMaxDepth,
  }
}

export async function setTransferLimits(
  values: Omit<TransferLimits, 'updatedAt' | 'usingDefaults'>,
): Promise<TransferLimits> {
  return persist(values)
}

export async function resetTransferLimitsToDefaults(): Promise<TransferLimits> {
  return persist(productDefaultTransferLimits())
}

/** Snapshot for audit change deltas. */
export function transferLimitsSnapshot(
  limits: Omit<TransferLimits, 'updatedAt' | 'usingDefaults'> | TransferLimits,
): Record<string, unknown> {
  return {
    nsStorageQuotaBytes: limits.nsStorageQuotaBytes,
    repoStorageQuotaBytes: limits.repoStorageQuotaBytes,
    nsMaxConcurrentUploads: limits.nsMaxConcurrentUploads,
    repoMaxConcurrentUploads: limits.repoMaxConcurrentUploads,
    nsMaxUploadBytes: limits.nsMaxUploadBytes,
    repoMaxUploadBytes: limits.repoMaxUploadBytes,
    zipMaxUncompressedBytes: limits.zipMaxUncompressedBytes,
    zipMaxRatio: limits.zipMaxRatio,
    zipMaxEntries: limits.zipMaxEntries,
    zipMaxDepth: limits.zipMaxDepth,
  }
}
