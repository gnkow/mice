import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  initialLargeUploadProgress,
  largeUploadPercent,
  largeUploadPhaseLabel,
  largeUploadStatusText,
  shouldResetUploadModalFields,
} from './largeUploadProgress.ts'

describe('largeUploadProgress display helpers', () => {
  it('labels each phase for the modal status line', () => {
    assert.equal(largeUploadPhaseLabel('hash'), 'Hashing')
    assert.equal(largeUploadPhaseLabel('create'), 'Preparing')
    assert.equal(largeUploadPhaseLabel('chunks'), 'Uploading')
    assert.equal(largeUploadPhaseLabel('complete'), 'Finalizing')
    assert.equal(largeUploadPhaseLabel('commit'), 'Committing')
    assert.equal(largeUploadPhaseLabel(undefined), 'Uploading')
  })

  it('computes a clamped percent from bytesSent/totalBytes', () => {
    assert.equal(largeUploadPercent(null), 0)
    assert.equal(
      largeUploadPercent({
        phase: 'chunks',
        bytesSent: 50,
        totalBytes: 100,
        chunksDone: 1,
        chunksTotal: 2,
      }),
      50,
    )
    assert.equal(
      largeUploadPercent({
        phase: 'hash',
        bytesSent: 150,
        totalBytes: 100,
        chunksDone: 0,
        chunksTotal: 1,
      }),
      100,
    )
  })

  it('builds a Preparing snapshot used after hashing, before workspace create', () => {
    assert.deepEqual(initialLargeUploadProgress(10 * 1024 * 1024, 4 * 1024 * 1024), {
      phase: 'create',
      bytesSent: 0,
      totalBytes: 10 * 1024 * 1024,
      chunksDone: 0,
      chunksTotal: 3,
    })
  })

  it('formats active and paused status lines with the file name', () => {
    assert.equal(
      largeUploadStatusText({ paused: false, fileName: 'Claude.dmg', phase: 'hash' }),
      'Hashing Claude.dmg',
    )
    assert.equal(
      largeUploadStatusText({
        paused: false,
        stopping: true,
        fileName: 'Claude.dmg',
        phase: 'chunks',
      }),
      'Stopping Claude.dmg',
    )
    assert.equal(
      largeUploadStatusText({ paused: true, fileName: 'Claude.dmg', phase: 'chunks' }),
      'Stopped at Claude.dmg',
    )
    assert.equal(
      largeUploadStatusText({ paused: false, fileName: null, phase: null }),
      'Uploading file',
    )
  })

  it('does not reset modal fields while an upload is in flight', () => {
    assert.equal(
      shouldResetUploadModalFields({ modalNewlyOpened: true, uploadInFlight: false }),
      true,
    )
    assert.equal(
      shouldResetUploadModalFields({ modalNewlyOpened: true, uploadInFlight: true }),
      false,
    )
    assert.equal(
      shouldResetUploadModalFields({ modalNewlyOpened: false, uploadInFlight: false }),
      false,
    )
  })
})
