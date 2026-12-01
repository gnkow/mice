import { OxenApiError, type PaginatedDirEntriesResponse } from './types.ts'

/**
 * Oxen 404s empty commit tips / missing dirs with "Could not find path…".
 * Treat those as an empty listing (same idea as jobs listDirEntries).
 * Repository-missing 404s keep their own wording and must still throw.
 */
export function isOxenEmptyDirNotFound(err: unknown): boolean {
  if (!(err instanceof OxenApiError) || err.status !== 404) return false
  return /could not find path/i.test(err.message)
}

export function emptyDirListing(): PaginatedDirEntriesResponse {
  return {
    status: 'success',
    status_message: 'resource_found',
    entries: [],
    page_number: 1,
    page_size: 0,
    total_pages: 0,
    total_entries: 0,
  }
}
