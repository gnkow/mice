import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { describe, it } from 'node:test'
import {
  HASH_NOT_IN_REPOSITORY,
  assertHashesReachableInRepo,
  contentHashFromVersionsDownloadPath,
  looksLikeOxenContentHash,
  parseGzipHashList,
} from '../../src/packages/proxy/lib/versionHashReachability.js'

/**
 * Seam: content-hash reachability from the named repo (#185 / Q22).
 * Catches: parse hashes; refuse foreign hash; admit when probe says reachable.
 * Misses: proxy HTTP wiring.
 */
describe('versionHashReachability (#185)', () => {
  it('parses line-delimited hashes from a gzip body', () => {
    const gz = gzipSync(Buffer.from('abc\ndef\n\n  ghi  \n'))
    const parsed = parseGzipHashList(gz)
    assert.equal(parsed.ok, true)
    if (parsed.ok) assert.deepEqual(parsed.hashes, ['abc', 'def', 'ghi'])
  })

  it('refuses an empty hash list', () => {
    const parsed = parseGzipHashList(gzipSync(Buffer.from('\n\n')))
    assert.equal(parsed.ok, false)
  })

  it('admits when every hash is reachable in the named repo', async () => {
    const result = await assertHashesReachableInRepo({
      namespace: 'ns',
      repo: 'public',
      hashes: ['h1', 'h2'],
      probe: async ({ hash }) => hash === 'h1' || hash === 'h2',
    })
    assert.deepEqual(result, { ok: true })
  })

  it('refuses a hash that is not reachable from the named repo', async () => {
    const result = await assertHashesReachableInRepo({
      namespace: 'ns',
      repo: 'public',
      hashes: ['public-hash', 'secret-hash'],
      probe: async ({ hash }) => hash === 'public-hash',
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.code, HASH_NOT_IN_REPOSITORY)
      assert.equal(result.hash, 'secret-hash')
    }
  })

  it('detects GET /versions/{hash} but not revision/path or metadata', () => {
    assert.equal(looksLikeOxenContentHash('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), true)
    assert.equal(looksLikeOxenContentHash('main'), false)
    assert.equal(
      contentHashFromVersionsDownloadPath(
        '/api/repos/n/r/versions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    )
    assert.equal(
      contentHashFromVersionsDownloadPath(
        '/api/repos/n/r/versions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/metadata',
      ),
      null,
    )
    assert.equal(
      contentHashFromVersionsDownloadPath('/api/repos/n/r/versions/main/file.txt'),
      null,
    )
  })
})
