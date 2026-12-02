import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatExportInfo, type ExportManifest } from './api.ts'

/**
 * Seam: export status copy includes completeness (#179).
 * Catches: Pin + file_count wording; omitted count when present.
 */
describe('formatExportInfo (#179)', () => {
  const manifest: ExportManifest = {
    format: 'mice-export-manifest/1',
    pin: 'abcdef0123456789abcdef0123456789',
    root: '',
    file_count: 12,
    omitted: [],
  }

  it('includes Pin and file count', () => {
    assert.equal(
      formatExportInfo('sample.zip', manifest.pin, 'main', manifest),
      'Downloaded sample.zip (Pin abcdef012345 from main, 12 files)',
    )
  })

  it('mentions omitted paths when present', () => {
    const withOmit: ExportManifest = {
      ...manifest,
      file_count: 11,
      omitted: [{ path: 'secret.bin', reason: 'authz' }],
    }
    assert.match(
      formatExportInfo('sample.zip', withOmit.pin, undefined, withOmit),
      /11 files, 1 omitted/,
    )
  })
})
