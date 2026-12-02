import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  EXPORT_CHECKSUM_ENTRY,
  EXPORT_MANIFEST_ENTRY,
  EXPORT_PAYLOAD_ENTRY,
  buildPreparedExportArtifact,
  parseStoreZipEntries,
  verifyPreparedExportArtifact,
} from '../../src/packages/proxy/lib/exportArtifact.js'
import { buildExportManifest } from '../../src/packages/proxy/lib/exportManifest.js'

/**
 * Seam: prepared export artifact layout + checksum (#181).
 * Catches: manifest-first order; trailing checksum; truncate fails verify.
 * Misses: proxy streaming / ranged prepared store (#182).
 */
describe('buildPreparedExportArtifact (#181)', () => {
  const manifest = buildExportManifest({
    pin: 'a'.repeat(32),
    root: '',
    included: ['readme.md'],
    omitted: [],
  })
  const payload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])

  it('places the manifest before the archive payload', () => {
    const artifact = buildPreparedExportArtifact(manifest, payload)
    const entries = parseStoreZipEntries(artifact)
    assert.equal(entries[0]?.name, EXPORT_MANIFEST_ENTRY)
    assert.equal(entries[1]?.name, EXPORT_PAYLOAD_ENTRY)
    assert.equal(entries[2]?.name, EXPORT_CHECKSUM_ENTRY)
    assert.deepEqual(entries[1]?.data, payload)
  })

  it('verifies a complete artifact', () => {
    const artifact = buildPreparedExportArtifact(manifest, payload)
    const result = verifyPreparedExportArtifact(artifact)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.manifest.pin, manifest.pin)
    assert.deepEqual(result.payload, payload)
    assert.match(result.digest, /^[0-9a-f]{64}$/)
  })

  it('fails verification when the artifact is truncated', () => {
    const artifact = buildPreparedExportArtifact(manifest, payload)
    const truncated = artifact.subarray(0, Math.floor(artifact.length * 0.5))
    const result = verifyPreparedExportArtifact(truncated)
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /truncat|checksum|missing|invalid|zip/i)
  })

  it('fails verification when the payload is tampered', () => {
    const artifact = buildPreparedExportArtifact(manifest, payload)
    const copy = new Uint8Array(artifact)
    // Mutate a payload byte while leaving the trailing checksum entry intact.
    let at = -1
    for (let i = 0; i + payload.length <= copy.length; i++) {
      let ok = true
      for (let j = 0; j < payload.length; j++) {
        if (copy[i + j] !== payload[j]) {
          ok = false
          break
        }
      }
      if (ok) {
        at = i
        break
      }
    }
    assert.ok(at >= 0)
    copy[at]! ^= 0xff
    const result = verifyPreparedExportArtifact(copy)
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.match(result.error, /checksum mismatch/i)
  })
})
