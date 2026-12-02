import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildExportManifest,
  classifyExportPaths,
  decodeExportManifestHeader,
  digestExportManifest,
  encodeExportManifestHeader,
  exportRootFromPinnedPath,
} from '../../src/packages/proxy/lib/exportManifest.js'

/**
 * Seam: export completeness manifest (#179 / Q6).
 * Catches: Pin + counts; authz omissions listed; header round-trip.
 * Misses: prepared artifact packaging (#181).
 */
describe('classifyExportPaths (#179)', () => {
  it('keeps readable paths and lists authz-denied ones', () => {
    const result = classifyExportPaths(['a.txt', 'secret/b.txt', 'c.txt'], (path) => path !== 'secret/b.txt')
    assert.deepEqual(result.included, ['a.txt', 'c.txt'])
    assert.deepEqual(result.omitted, [
      { path: 'secret/b.txt', reason: 'authz' },
    ])
  })
})

describe('buildExportManifest (#179)', () => {
  it('declares Pin, included count, and omitted paths', () => {
    const manifest = buildExportManifest({
      pin: 'a'.repeat(32),
      root: 'data',
      included: ['data/a.csv', 'data/b.csv'],
      omitted: [{ path: 'data/hidden.bin', reason: 'authz' }],
    })
    assert.equal(manifest.format, 'mice-export-manifest/1')
    assert.equal(manifest.pin, 'a'.repeat(32))
    assert.equal(manifest.root, 'data')
    assert.equal(manifest.file_count, 2)
    assert.deepEqual(manifest.omitted, [{ path: 'data/hidden.bin', reason: 'authz' }])
  })

  it('round-trips through the export header encoding', () => {
    const manifest = buildExportManifest({
      pin: 'b'.repeat(32),
      root: '',
      included: ['readme.md'],
      omitted: [],
    })
    const encoded = encodeExportManifestHeader(manifest)
    assert.deepEqual(decodeExportManifestHeader(encoded), manifest)
  })

  it('digests the canonical manifest for audit (#180)', () => {
    const manifest = buildExportManifest({
      pin: 'c'.repeat(32),
      root: '',
      included: ['a.txt'],
      omitted: [],
    })
    const digest = digestExportManifest(manifest)
    assert.match(digest, /^[0-9a-f]{64}$/)
    assert.equal(digestExportManifest(manifest), digest)
  })
})

describe('exportRootFromPinnedPath (#179)', () => {
  it('returns the path after the Pin segment', () => {
    const pin = 'c'.repeat(32)
    assert.equal(
      exportRootFromPinnedPath(`/api/repos/ns/r/export/download/${pin}/data/sub`),
      'data/sub',
    )
    assert.equal(exportRootFromPinnedPath(`/api/repos/ns/r/export/download/${pin}`), '')
  })
})
