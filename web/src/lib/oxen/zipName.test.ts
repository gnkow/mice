import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isZipFilename } from './zipName.ts'

describe('isZipFilename', () => {
  it('matches .zip regardless of case', () => {
    assert.equal(isZipFilename('data.zip'), true)
    assert.equal(isZipFilename('DATA.ZIP'), true)
    assert.equal(isZipFilename('folder/archive.Zip'), true)
  })

  it('rejects non-zip names', () => {
    assert.equal(isZipFilename('data.csv'), false)
    assert.equal(isZipFilename('zip'), false)
    assert.equal(isZipFilename('data.zip.bak'), false)
    assert.equal(isZipFilename(''), false)
  })
})
