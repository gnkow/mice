import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  buildCommitTransferManifest,
  deriveCommitTransferManifest,
} from '../../src/packages/audit/lib/commitTransferManifest.js'
import { TRANSFER_MANIFEST_SCHEMA } from '../../src/packages/audit/lib/transferManifest.js'

/**
 * Seam: commit-level transfer manifest builders (#186 / #187).
 * Catches: kind + sorted digests matching injected tree.
 * Misses: proxy Outcome wiring (HTTP tests).
 */

describe('commitTransferManifest (#186/#187)', () => {
  it('builds a cli_push manifest from tree entries', () => {
    const a = createHash('sha256').update('a').digest('hex')
    const b = createHash('sha256').update('b').digest('hex')
    const m = buildCommitTransferManifest({
      kind: 'cli_push',
      entries: [
        { path: 'z.txt', sha256: b },
        { path: 'a.txt', sha256: a },
      ],
    })
    assert.equal(m.schema, TRANSFER_MANIFEST_SCHEMA)
    assert.equal(m.kind, 'cli_push')
    assert.equal(m.files.length, 2)
    assert.equal(m.files[0]!.path, 'a.txt')
    assert.equal(m.files[0]!.sha256, a)
    assert.equal(m.files[1]!.path, 'z.txt')
    assert.equal(m.files[1]!.sha256, b)
  })

  it('derives via injectable tree lister', async () => {
    const digest = createHash('sha256').update('body').digest('hex')
    const m = await deriveCommitTransferManifest({
      kind: 'cli_clone',
      namespace: 'ns',
      repo: 'r',
      commitId: 'c1',
      listTree: async () => [{ path: 'runs/x.csv', sha256: digest }],
    })
    assert.equal(m.kind, 'cli_clone')
    assert.equal(m.files[0]!.path, 'runs/x.csv')
    assert.equal(m.files[0]!.sha256, digest)
  })
})
