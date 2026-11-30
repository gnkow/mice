import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MERGE_COMMIT_DISPOSITION_KEY,
  coerceDispositionForSigner,
  defaultDispositionMap,
  readDispositionFromBody,
  signerAuthoredCommit,
  sortDispositionRows,
} from './disposition'

describe('defaultDispositionMap', () => {
  it('defaults listed commits to valid and optionally the merge sentinel', () => {
    assert.deepEqual(defaultDispositionMap(['a', 'b']), { a: 'valid', b: 'valid' })
    assert.deepEqual(defaultDispositionMap(['a'], { includeMergeCommit: true }), {
      a: 'valid',
      [MERGE_COMMIT_DISPOSITION_KEY]: 'valid',
    })
  })
})

describe('signerAuthoredCommit', () => {
  it('matches iss|sub author keys', () => {
    assert.equal(
      signerAuthoredCommit({ iss: 'mice-dev', sub: 'mice' }, 'mice-dev|mice'),
      true,
    )
    assert.equal(
      signerAuthoredCommit({ iss: 'mice-dev', sub: 'mice' }, 'other|user'),
      false,
    )
  })
})

describe('readDispositionFromBody', () => {
  it('reads disposition or dispositionMap', () => {
    assert.deepEqual(readDispositionFromBody({ disposition: { a: 'valid', b: 'invalid' } }), {
      a: 'valid',
      b: 'invalid',
    })
    assert.deepEqual(readDispositionFromBody({ dispositionMap: { c: 'invalid' } }), {
      c: 'invalid',
    })
    assert.equal(readDispositionFromBody({ branch: 'main' }), null)
  })
})

describe('coerceDispositionForSigner', () => {
  it('forces Invalid when the signer authored a Valid row', () => {
    const coerced = coerceDispositionForSigner(
      { a: 'valid', b: 'valid' },
      [
        { id: 'a', message: 'mine', author: 'mice-dev|mice' },
        { id: 'b', message: 'theirs', author: 'other|user' },
      ],
      { iss: 'mice-dev', sub: 'mice' },
    )
    assert.deepEqual(coerced, { a: 'invalid', b: 'valid' })
  })
})

describe('sortDispositionRows', () => {
  it('orders merge sentinel first, then newest timestamp first', () => {
    const sorted = sortDispositionRows([
      {
        id: 'old',
        message: 'old',
        author: 'a|b',
        timestamp: '2024-01-01T00:00:00Z',
      },
      {
        id: MERGE_COMMIT_DISPOSITION_KEY,
        message: 'merge',
        author: '',
        isMergeCommit: true,
      },
      {
        id: 'new',
        message: 'new',
        author: 'a|b',
        timestamp: '2024-06-01T00:00:00Z',
      },
    ])
    assert.deepEqual(
      sorted.map((r) => r.id),
      [MERGE_COMMIT_DISPOSITION_KEY, 'new', 'old'],
    )
  })
})
