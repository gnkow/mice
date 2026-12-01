import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { listDirectory } from './api.ts'
import { isOxenEmptyDirNotFound } from './listDirectory.ts'
import { OxenApiError } from './types.ts'

/**
 * Seam: empty-branch dir listing (#166 Phase 3).
 * Catches: oxen "Could not find path" 404 → empty entries; repo-missing still throws.
 * Misses: RepoDirPicker empty-state copy.
 */
;(globalThis as { localStorage?: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

describe('isOxenEmptyDirNotFound', () => {
  it('matches path-not-found 404s from oxen', () => {
    assert.equal(
      isOxenEmptyDirNotFound(
        new OxenApiError('Could not find path:', 404, {
          status: 'error',
          status_message: 'resource_not_found',
          error: { detail: 'Could not find path:' },
        }),
      ),
      true,
    )
    assert.equal(
      isOxenEmptyDirNotFound(
        new OxenApiError('Could not find path: missing/dir', 404, null),
      ),
      true,
    )
  })

  it('does not match repository-missing or other errors', () => {
    assert.equal(
      isOxenEmptyDirNotFound(
        new OxenApiError("Repository 'demo/sample' not found", 404, {
          status: 'error',
          status_message: 'resource_not_found',
        }),
      ),
      false,
    )
    assert.equal(isOxenEmptyDirNotFound(new OxenApiError('boom', 500, null)), false)
    assert.equal(isOxenEmptyDirNotFound(new Error('Could not find path:')), false)
  })
})

describe('listDirectory empty tip (#166)', () => {
  it('returns an empty listing when oxen 404s Could not find path', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'resource_not_found',
          error: { detail: 'Could not find path:' },
        }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch

    const res = await listDirectory('demo', 'sample', 'empty-wip', '')
    assert.deepEqual(res.entries, [])
    assert.equal(res.total_entries, 0)
  })

  it('still throws when the repository is missing', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: 'error',
          status_message: 'resource_not_found',
          status_description: "Repository 'demo/sample' not found",
          error: { detail: "Repository 'demo/sample' not found" },
        }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch

    await assert.rejects(
      () => listDirectory('demo', 'sample', 'main', ''),
      (err: unknown) =>
        err instanceof OxenApiError &&
        err.status === 404 &&
        /repository/i.test(err.message),
    )
  })
})
