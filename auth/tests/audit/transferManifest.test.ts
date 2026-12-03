import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'
import {
  TRANSFER_MANIFEST_SCHEMA,
  buildChunkedUploadManifest,
  buildZipImportManifest,
  dosDateTimeToIso,
  parseClientAssertedFileMeta,
  transferManifestOutcomeDetail,
} from '../../src/packages/audit/lib/transferManifest.js'

/**
 * Seam: transfer manifest builders (#176).
 * Catches: chunked + zip shapes; client_asserted labelling; DOS mtime.
 * Misses: Outcome wiring (HTTP tests).
 */

describe('transferManifest (#176)', () => {
  it('parses client-asserted name and mtime from create body', () => {
    const meta = parseClientAssertedFileMeta({
      file_name: 'plate.csv',
      client_mtime: '2024-06-15T12:00:00.000Z',
    })
    assert.equal(meta.name, 'plate.csv')
    assert.equal(meta.mtime, '2024-06-15T12:00:00.000Z')

    const fromMs = parseClientAssertedFileMeta({
      filename: 'a.bin',
      lastModified: 1_700_000_000_000,
    })
    assert.equal(fromMs.name, 'a.bin')
    assert.equal(fromMs.mtime, new Date(1_700_000_000_000).toISOString())
  })

  it('builds a chunked-upload manifest with client_asserted fields', () => {
    const digest = createHash('sha256').update('x').digest('hex')
    const m = buildChunkedUploadManifest({
      path: 'incoming/plate.csv',
      sha256: digest,
      clientAsserted: {
        name: 'plate.csv',
        mtime: '2024-06-15T12:00:00.000Z',
      },
    })
    assert.equal(m.schema, TRANSFER_MANIFEST_SCHEMA)
    assert.equal(m.kind, 'chunked_upload')
    assert.equal(m.files.length, 1)
    assert.equal(m.files[0]!.path, 'incoming/plate.csv')
    assert.equal(m.files[0]!.sha256, digest)
    assert.equal(m.files[0]!.client_asserted.name, 'plate.csv')
    assert.equal(m.files[0]!.client_asserted.mtime, '2024-06-15T12:00:00.000Z')
    assert.deepEqual(transferManifestOutcomeDetail(m), { transfer_manifest: m })
  })

  it('converts DOS date/time to ISO', () => {
    // 2024-01-02 03:04:06 — pack DOS fields
    const year = 2024 - 1980
    const month = 1
    const day = 2
    const dosDate = (year << 9) | (month << 5) | day
    const hour = 3
    const minute = 4
    const second = 3 // *2 = 6
    const dosTime = (hour << 11) | (minute << 5) | second
    const iso = dosDateTimeToIso(dosTime, dosDate)
    assert.equal(iso, '2024-01-02T03:04:06.000Z')
  })

  it('builds a zip-import manifest with per-file SHA-256 and client_asserted names', () => {
    const a = new TextEncoder().encode('alpha')
    const b = new TextEncoder().encode('beta')
    const zip = Buffer.from(
      buildStoreZip([
        { name: 'dir/a.txt', data: a },
        { name: 'dir/b.txt', data: b },
      ]),
    )
    const m = buildZipImportManifest(zip)
    assert.ok(m)
    assert.equal(m!.kind, 'zip_import')
    assert.equal(m!.files.length, 2)
    assert.equal(m!.files[0]!.path, 'dir/a.txt')
    assert.equal(m!.files[0]!.sha256, createHash('sha256').update(a).digest('hex'))
    assert.equal(m!.files[0]!.client_asserted.name, 'dir/a.txt')
    assert.equal(m!.files[1]!.sha256, createHash('sha256').update(b).digest('hex'))
  })
})
