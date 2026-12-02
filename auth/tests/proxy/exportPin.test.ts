import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  looksLikeExportPin,
  pinExportDownloadPath,
  resolveExportPin,
} from '../../src/packages/proxy/lib/exportPin.js'

/**
 * Seam: Pin-then-export path rewrite (#178).
 * Catches: commit passthrough; branch→tip; path segment rewrite.
 * Misses: proxy/oxen wiring (see exportPin.http.test).
 */
describe('resolveExportPin (#178)', () => {
  it('passes an explicit commit Pin through', async () => {
    const pin = 'a'.repeat(32)
    const result = await resolveExportPin({
      revision: pin,
      resolveBranchTip: async () => {
        throw new Error('should not resolve')
      },
    })
    assert.deepEqual(result, { ok: true, pin })
  })

  it('resolves a branch name to the tip Pin', async () => {
    const tip = 'b'.repeat(32)
    const result = await resolveExportPin({
      revision: 'main',
      resolveBranchTip: async (branch) => {
        assert.equal(branch, 'main')
        return tip
      },
    })
    assert.deepEqual(result, { ok: true, pin: tip, fromBranch: 'main' })
  })

  it('refuses when the tip cannot be resolved', async () => {
    const result = await resolveExportPin({
      revision: 'missing',
      resolveBranchTip: async () => undefined,
    })
    assert.equal(result.ok, false)
  })
})

describe('pinExportDownloadPath (#178)', () => {
  it('rewrites the revision segment to the Pin', () => {
    const pin = 'c'.repeat(32)
    const path = pinExportDownloadPath(
      '/api/repos/ns/r/export/download/main/data/sub',
      pin,
    )
    assert.equal(path, `/api/repos/ns/r/export/download/${pin}/data/sub`)
  })

  it('rewrites repo-root export (no path after revision)', () => {
    const pin = 'd'.repeat(32)
    assert.equal(
      pinExportDownloadPath('/api/repos/ns/r/export/download/main', pin),
      `/api/repos/ns/r/export/download/${pin}`,
    )
  })

  it('recognizes commit-shaped refs', () => {
    assert.equal(looksLikeExportPin('ab'.repeat(16)), true)
    assert.equal(looksLikeExportPin('main'), false)
  })
})
