import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildStoreZip } from '../../src/packages/proxy/lib/exportArtifact.js'
import {
  classifyZipSpecialEntry,
  findZipCaseCollision,
  isZipAbsolutePath,
  isZipParentRelativePath,
  isZipSymlinkEntry,
} from '../../src/packages/proxy/lib/zipSpecialEntries.js'
import { DEFAULT_ZIP_UNPACK_LIMITS } from '../../src/packages/proxy/lib/zipUnpackLimits.js'
import { scanZipUnpackLimits } from '../../src/packages/proxy/lib/zipUnpackScan.js'

/**
 * Seam: special zip entry refuse (#175).
 * Catches: symlink/absolute/parent/case-collision classify + scan refuse.
 * Misses: multipart framing; oxen-side unpack after allow.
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

/** Store zip with Unix symlink attrs on the single entry. */
function buildSymlinkZip(name: string, target: string): Buffer {
  const data = new TextEncoder().encode(target)
  const nameBytes = Buffer.from(name, 'utf8')
  const versionMadeBy = (3 << 8) | 20 // Unix host
  const externalAttrs = (0o120777 << 16) >>> 0 // S_IFLNK
  const local = concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(data.length),
    u32(data.length),
    u16(nameBytes.length),
    u16(0),
    nameBytes,
    data,
  ])
  const central = concat([
    u32(0x02014b50),
    u16(versionMadeBy),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(data.length),
    u32(data.length),
    u16(nameBytes.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(externalAttrs),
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

describe('zipSpecialEntries (#175)', () => {
  it('detects Unix symlink mode', () => {
    assert.equal(isZipSymlinkEntry((3 << 8) | 20, (0o120777 << 16) >>> 0), true)
    assert.equal(isZipSymlinkEntry(20, (0o120777 << 16) >>> 0), false)
    assert.equal(isZipSymlinkEntry((3 << 8) | 20, (0o100644 << 16) >>> 0), false)
  })

  it('detects absolute and parent-relative paths', () => {
    assert.equal(isZipAbsolutePath('/etc/passwd'), true)
    assert.equal(isZipAbsolutePath('\\Windows\\system32'), true)
    assert.equal(isZipAbsolutePath('C:/secret'), true)
    assert.equal(isZipAbsolutePath('rel/ok.txt'), false)
    assert.equal(isZipParentRelativePath('../escape.txt'), true)
    assert.equal(isZipParentRelativePath('a/../../b'), true)
    assert.equal(isZipParentRelativePath('a\\..\\b'), true)
    assert.equal(isZipParentRelativePath('a/b.txt'), false)
  })

  it('classifies entry classes', () => {
    const sym = classifyZipSpecialEntry({
      name: 'link',
      versionMadeBy: (3 << 8) | 20,
      externalAttrs: (0o120777 << 16) >>> 0,
    })
    assert.equal(sym?.entryClass, 'symlink')

    const abs = classifyZipSpecialEntry({
      name: '/abs.txt',
      versionMadeBy: 20,
      externalAttrs: 0,
    })
    assert.equal(abs?.entryClass, 'absolute_path')

    const parent = classifyZipSpecialEntry({
      name: 'a/../b.txt',
      versionMadeBy: 20,
      externalAttrs: 0,
    })
    assert.equal(parent?.entryClass, 'parent_path')

    assert.equal(
      classifyZipSpecialEntry({ name: 'ok.txt', versionMadeBy: 20, externalAttrs: 0 }),
      null,
    )
  })

  it('finds case-only collisions', () => {
    assert.deepEqual(findZipCaseCollision(['Readme.md', 'readme.md']), {
      a: 'Readme.md',
      b: 'readme.md',
    })
    assert.equal(findZipCaseCollision(['a.txt', 'b.txt']), null)
  })
})

describe('scanZipUnpackLimits special entries (#175)', () => {
  it('refuses a symlink entry', () => {
    const zip = buildSymlinkZip('link', '/tmp/target')
    const d = scanZipUnpackLimits(zip, DEFAULT_ZIP_UNPACK_LIMITS)
    assert.equal(d.allow, false)
    if (!d.allow) {
      assert.equal(d.code, 'zip_symlink')
      assert.equal(d.entryClass, 'symlink')
      assert.equal(d.entry, 'link')
    }
  })

  it('refuses absolute path entries', () => {
    const zip = Buffer.from(
      buildStoreZip([{ name: '/etc/passwd', data: new Uint8Array([1]) }]),
    )
    const d = scanZipUnpackLimits(zip, DEFAULT_ZIP_UNPACK_LIMITS)
    assert.equal(d.allow, false)
    if (!d.allow) {
      assert.equal(d.code, 'zip_absolute_path')
      assert.equal(d.entryClass, 'absolute_path')
    }
  })

  it('refuses parent-relative path entries', () => {
    const zip = Buffer.from(
      buildStoreZip([{ name: '../escape.txt', data: new Uint8Array([1]) }]),
    )
    const d = scanZipUnpackLimits(zip, DEFAULT_ZIP_UNPACK_LIMITS)
    assert.equal(d.allow, false)
    if (!d.allow) {
      assert.equal(d.code, 'zip_parent_path')
      assert.equal(d.entryClass, 'parent_path')
    }
  })

  it('refuses case-colliding file names', () => {
    const zip = Buffer.from(
      buildStoreZip([
        { name: 'Readme.md', data: new TextEncoder().encode('A') },
        { name: 'readme.md', data: new TextEncoder().encode('B') },
      ]),
    )
    const d = scanZipUnpackLimits(zip, DEFAULT_ZIP_UNPACK_LIMITS)
    assert.equal(d.allow, false)
    if (!d.allow) {
      assert.equal(d.code, 'zip_case_collision')
      assert.equal(d.entryClass, 'case_collision')
    }
  })

  it('allows an ordinary relative file', () => {
    const zip = Buffer.from(
      buildStoreZip([{ name: 'data/ok.txt', data: new TextEncoder().encode('ok') }]),
    )
    const d = scanZipUnpackLimits(zip, DEFAULT_ZIP_UNPACK_LIMITS)
    assert.equal(d.allow, true)
  })
})
