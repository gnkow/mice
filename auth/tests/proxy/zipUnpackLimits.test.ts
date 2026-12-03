import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'
import {
  decideZipUnpackLimits,
  DEFAULT_ZIP_UNPACK_LIMITS,
  zipEntryDepth,
  zipUnpackLimitsFromSettings,
  type ZipUnpackLimits,
} from '../../src/packages/proxy/lib/zipUnpackLimits.js'
import { scanZipUnpackLimits } from '../../src/packages/proxy/lib/zipUnpackScan.js'

/**
 * Seam: pure zip unpack limit decision + CD scan (#174).
 * Catches: count/depth/size/ratio refuse; env override; happy small zip.
 * Misses: multipart framing; special-entry policy (#175).
 */

function u16(n: number): Uint8Array {
  const b = new Uint8Array(2)
  b[0] = n & 0xff
  b[1] = (n >>> 8) & 0xff
  return b
}
function u32(n: number): Uint8Array {
  const b = new Uint8Array(4)
  b[0] = n & 0xff
  b[1] = (n >>> 8) & 0xff
  b[2] = (n >>> 16) & 0xff
  b[3] = (n >>> 24) & 0xff
  return b
}
function concat(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0)
  const out = new Uint8Array(len)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** Minimal deflated zip with one file (honest CD sizes). */
function buildDeflatedZip(name: string, raw: Uint8Array): Buffer {
  const compressed = deflateRawSync(raw)
  const nameBytes = Buffer.from(name, 'utf8')
  const local = concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(8), // deflate
    u16(0),
    u16(0),
    u32(0), // crc skipped for scan
    u32(compressed.length),
    u32(raw.length),
    u16(nameBytes.length),
    u16(0),
    nameBytes,
    compressed,
  ])
  const central = concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(0),
    u32(compressed.length),
    u32(raw.length),
    u16(nameBytes.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    nameBytes,
  ])
  const end = concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(central.length),
    u32(local.length),
    u16(0),
  ])
  return Buffer.from(concat([local, central, end]))
}

const tight: ZipUnpackLimits = {
  maxUncompressedBytes: 100,
  maxRatio: 10,
  maxEntries: 3,
  maxDepth: 2,
}

describe('zipUnpackLimits (#174)', () => {
  it('computes path depth from non-empty segments', () => {
    assert.equal(zipEntryDepth('a.txt'), 1)
    assert.equal(zipEntryDepth('a/b/c.txt'), 3)
    assert.equal(zipEntryDepth('a/b/'), 2)
  })

  it('allows stats within limits', () => {
    const d = decideZipUnpackLimits(
      { entries: 2, maxDepth: 2, compressedBytes: 20, uncompressedBytes: 80 },
      tight,
    )
    assert.equal(d.allow, true)
  })

  it('refuses too many entries', () => {
    const d = decideZipUnpackLimits(
      { entries: 4, maxDepth: 1, compressedBytes: 10, uncompressedBytes: 10 },
      tight,
    )
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_too_many_entries')
  })

  it('refuses path too deep', () => {
    const d = decideZipUnpackLimits(
      { entries: 1, maxDepth: 3, compressedBytes: 10, uncompressedBytes: 10 },
      tight,
    )
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_path_too_deep')
  })

  it('refuses uncompressed too large', () => {
    const d = decideZipUnpackLimits(
      { entries: 1, maxDepth: 1, compressedBytes: 10, uncompressedBytes: 101 },
      tight,
    )
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_uncompressed_too_large')
  })

  it('refuses compression ratio too high', () => {
    const d = decideZipUnpackLimits(
      { entries: 1, maxDepth: 1, compressedBytes: 5, uncompressedBytes: 80 },
      tight,
    )
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_ratio_too_high')
  })

  it('maps instance Settings fields onto scan caps', () => {
    const lim = zipUnpackLimitsFromSettings({
      zipMaxUncompressedBytes: 1234,
      zipMaxRatio: 7,
      zipMaxEntries: 9,
      zipMaxDepth: 4,
    })
    assert.equal(lim.maxUncompressedBytes, 1234)
    assert.equal(lim.maxRatio, 7)
    assert.equal(lim.maxEntries, 9)
    assert.equal(lim.maxDepth, 4)
  })
})

describe('scanZipUnpackLimits (#174)', () => {
  it('allows a small store zip under defaults', () => {
    const zip = Buffer.from(
      buildStoreZip([{ name: 'hello.txt', data: new TextEncoder().encode('hi') }]),
    )
    const d = scanZipUnpackLimits(zip, DEFAULT_ZIP_UNPACK_LIMITS)
    assert.equal(d.allow, true)
    if (d.allow) {
      assert.equal(d.stats.entries, 1)
      assert.equal(d.stats.uncompressedBytes, 2)
    }
  })

  it('refuses when entry count exceeds limit', () => {
    const zip = Buffer.from(
      buildStoreZip([
        { name: 'a.txt', data: new Uint8Array([1]) },
        { name: 'b.txt', data: new Uint8Array([2]) },
        { name: 'c.txt', data: new Uint8Array([3]) },
        { name: 'd.txt', data: new Uint8Array([4]) },
      ]),
    )
    const d = scanZipUnpackLimits(zip, tight)
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_too_many_entries')
  })

  it('refuses when path depth exceeds limit', () => {
    const zip = Buffer.from(
      buildStoreZip([{ name: 'a/b/c.txt', data: new Uint8Array([1]) }]),
    )
    const d = scanZipUnpackLimits(zip, tight)
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_path_too_deep')
  })

  it('refuses when declared uncompressed size exceeds limit', () => {
    const zip = Buffer.from(
      buildStoreZip([{ name: 'big.bin', data: new Uint8Array(101) }]),
    )
    const d = scanZipUnpackLimits(zip, tight)
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_uncompressed_too_large')
  })

  it('refuses a high-ratio deflated zip', () => {
    // Highly compressible payload → ratio >> tight.maxRatio
    const raw = new Uint8Array(80).fill(0)
    const zip = buildDeflatedZip('zeros.bin', raw)
    const d = scanZipUnpackLimits(zip, tight)
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_ratio_too_high')
  })

  it('refuses malformed bytes without EOCD', () => {
    const d = scanZipUnpackLimits(Buffer.from('not-a-zip'), tight)
    assert.equal(d.allow, false)
    if (!d.allow) assert.equal(d.code, 'zip_malformed')
  })
})
