import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parseBytesRange,
  slicePreparedExport,
} from '../../src/packages/proxy/lib/exportRange.js'

/**
 * Seam: byte-range parsing for prepared exports (#182).
 * Catches: open-ended / suffix / 416; full body when no Range.
 * Misses: multi-range; proxy store resume (#182 HTTP).
 */
describe('parseBytesRange (#182)', () => {
  it('returns null range when the header is absent', () => {
    assert.deepEqual(parseBytesRange(null, 100), { ok: true, range: null })
  })

  it('parses bytes=start-end', () => {
    assert.deepEqual(parseBytesRange('bytes=0-9', 100), {
      ok: true,
      range: { start: 0, end: 9 },
    })
  })

  it('parses open-ended bytes=start-', () => {
    assert.deepEqual(parseBytesRange('bytes=50-', 100), {
      ok: true,
      range: { start: 50, end: 99 },
    })
  })

  it('parses suffix bytes=-N', () => {
    assert.deepEqual(parseBytesRange('bytes=-20', 100), {
      ok: true,
      range: { start: 80, end: 99 },
    })
  })

  it('rejects unsatisfiable start past total', () => {
    assert.deepEqual(parseBytesRange('bytes=100-', 100), {
      ok: false,
      reason: 'unsatisfiable',
    })
  })
})

describe('slicePreparedExport (#182)', () => {
  const artifact = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19])

  it('serves the full body with Accept-Ranges when no Range', () => {
    const result = slicePreparedExport(artifact, null)
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, artifact)
    assert.equal(result.headers['accept-ranges'], 'bytes')
    assert.equal(result.headers['content-length'], '10')
  })

  it('returns 206 with Content-Range for a partial request', () => {
    const result = slicePreparedExport(artifact, 'bytes=2-5')
    assert.equal(result.status, 206)
    assert.deepEqual(result.body, new Uint8Array([12, 13, 14, 15]))
    assert.equal(result.headers['content-range'], 'bytes 2-5/10')
    assert.equal(result.headers['content-length'], '4')
  })

  it('returns 416 when the range cannot be satisfied', () => {
    const result = slicePreparedExport(artifact, 'bytes=99-100')
    assert.equal(result.status, 416)
    assert.equal(result.headers['content-range'], 'bytes */10')
  })
})
