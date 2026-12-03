import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isValidatedImportTarget,
  resolveImportDestination,
} from './importDestination.ts'

describe('resolveImportDestination (#173)', () => {
  it('defaults away from validated tips to the first writable branch', () => {
    const d = resolveImportDestination({
      requested: 'main',
      allBranches: ['main', 'develop', 'wip'],
      validatedBranches: ['main'],
    })
    assert.equal(d.kind, 'writable')
    if (d.kind === 'writable') {
      assert.equal(d.branch, 'develop')
      assert.deepEqual(d.writableBranches, ['develop', 'wip'])
    }
  })

  it('keeps an explicitly requested writable branch', () => {
    const d = resolveImportDestination({
      requested: 'wip',
      allBranches: ['main', 'develop', 'wip'],
      validatedBranches: ['main'],
    })
    assert.equal(d.kind, 'writable')
    if (d.kind === 'writable') assert.equal(d.branch, 'wip')
  })

  it('reports only_validated when every tip is validated', () => {
    const d = resolveImportDestination({
      requested: 'main',
      allBranches: ['main', 'release'],
      validatedBranches: ['main', 'release'],
    })
    assert.equal(d.kind, 'only_validated')
    if (d.kind === 'only_validated') {
      assert.equal(d.branch, null)
      assert.equal(d.writableBranches.length, 0)
    }
  })
})

describe('isValidatedImportTarget', () => {
  it('detects validated names', () => {
    assert.equal(isValidatedImportTarget('main', ['main']), true)
    assert.equal(isValidatedImportTarget('develop', ['main']), false)
    assert.equal(isValidatedImportTarget('', ['main']), false)
  })
})
