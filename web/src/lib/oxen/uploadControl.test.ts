import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  canResumeUpload,
  completeNumChunks,
  formatUploadErrorMessage,
  isStaleUploadGeneration,
  normalizeOxenContentHash,
  resolveUploadAbortAction,
  sameOxenContentHash,
  settleUploadAbort,
  shouldApplyUploadProgress,
  shouldRestartUploadFromZero,
  shouldServerCancelUpload,
  shouldSkipVersionCreate,
} from './uploadControl.ts'

describe('resolveUploadAbortAction', () => {
  it('pauses on stop intent', () => {
    assert.equal(resolveUploadAbortAction('stop'), 'pause')
  })

  it('closes on cancel intent', () => {
    assert.equal(resolveUploadAbortAction('cancel'), 'close')
  })

  it('server-cancels on Cancel but not on Stop (#189)', () => {
    assert.equal(shouldServerCancelUpload('cancel'), true)
    assert.equal(shouldServerCancelUpload(null), true)
    assert.equal(shouldServerCancelUpload('stop'), false)
    assert.equal(shouldServerCancelUpload(null, { alreadyPaused: true }), false)
  })

  it('holds Resume until Stop has settled (no parallel upload)', () => {
    assert.equal(
      canResumeUpload({ busy: true, stopping: true, paused: false }),
      false,
    )
    assert.equal(
      canResumeUpload({ busy: true, stopping: false, paused: false }),
      false,
    )
    assert.equal(
      canResumeUpload({ busy: false, stopping: false, paused: true }),
      true,
    )
    assert.equal(shouldApplyUploadProgress({ aborted: true }), false)
    assert.equal(shouldApplyUploadProgress({ paused: true }), false)
    assert.equal(shouldApplyUploadProgress({ stopping: true }), false)
    assert.equal(shouldApplyUploadProgress({}), true)
  })

  it('closes when intent is missing (Escape / backdrop)', () => {
    assert.equal(resolveUploadAbortAction(null), 'close')
    assert.equal(resolveUploadAbortAction(undefined), 'close')
  })

  it('pauses when already paused even if intent was cleared', () => {
    assert.equal(resolveUploadAbortAction(null, { alreadyPaused: true }), 'pause')
  })
})

describe('settleUploadAbort', () => {
  it('ignores a stale generation so Resume cannot be closed by the stopped task', () => {
    // Resume bumps gen and clears intent before the old AbortError catch runs.
    assert.equal(
      settleUploadAbort({
        taskGen: 1,
        currentGen: 2,
        intent: null,
        alreadyPaused: false,
      }),
      'ignore',
    )
  })

  it('pauses the current generation on stop', () => {
    assert.equal(
      settleUploadAbort({
        taskGen: 3,
        currentGen: 3,
        intent: 'stop',
      }),
      'pause',
    )
  })

  it('closes the current generation on cancel', () => {
    assert.equal(
      settleUploadAbort({
        taskGen: 3,
        currentGen: 3,
        intent: 'cancel',
      }),
      'close',
    )
  })

  it('pauses when Stop already flipped paused before the catch runs', () => {
    assert.equal(
      settleUploadAbort({
        taskGen: 1,
        currentGen: 1,
        intent: null,
        alreadyPaused: true,
      }),
      'pause',
    )
  })
})

describe('isStaleUploadGeneration', () => {
  it('treats a mismatched generation as stale', () => {
    assert.equal(isStaleUploadGeneration(1, 2), true)
    assert.equal(isStaleUploadGeneration(2, 2), false)
  })
})

describe('completeNumChunks', () => {
  it('is the full-file chunk count (not a resume slice)', () => {
    // 384 MiB / 4 MiB = 96
    assert.equal(completeNumChunks(384 * 1024 * 1024, 4 * 1024 * 1024), 96)
  })

  it('does not shrink when only a suffix of chunks was uploaded this session', () => {
    const total = completeNumChunks(96 * 4 * 1024 * 1024, 4 * 1024 * 1024)
    const resumedFrom = 38
    const sliceLen = total - resumedFrom
    assert.equal(sliceLen, 58)
    assert.equal(total, 96)
  })
})

describe('shouldSkipVersionCreate', () => {
  it('creates on a fresh upload and skips create when resuming', () => {
    assert.equal(shouldSkipVersionCreate(0), false)
    assert.equal(shouldSkipVersionCreate(38 * 4 * 1024 * 1024), true)
  })
})

describe('shouldRestartUploadFromZero', () => {
  it('restarts when a resumed complete hits missing chunks / internal_server_error', () => {
    assert.equal(
      shouldRestartUploadFromZero(new Error('internal_server_error'), {
        resumedFromOffset: 96 * 4 * 1024 * 1024,
      }),
      true,
    )
    assert.equal(
      shouldRestartUploadFromZero(
        new Error('Number of chunks does not match expected number of chunks: 38 != 96'),
        { resumedFromOffset: 38 * 4 * 1024 * 1024 },
      ),
      true,
    )
  })

  it('does not restart a fresh (offset 0) failure', () => {
    assert.equal(
      shouldRestartUploadFromZero(new Error('internal_server_error'), {
        resumedFromOffset: 0,
      }),
      false,
    )
  })

  it('does not restart after Stop/Cancel abort (would look like auto-resume)', () => {
    const ac = new AbortController()
    ac.abort()
    assert.equal(
      shouldRestartUploadFromZero(new Error('internal_server_error'), {
        resumedFromOffset: 4 * 1024 * 1024,
        signal: ac.signal,
      }),
      false,
    )
    assert.equal(
      shouldRestartUploadFromZero(new DOMException('Upload aborted', 'AbortError'), {
        resumedFromOffset: 4 * 1024 * 1024,
      }),
      false,
    )
    assert.equal(
      shouldRestartUploadFromZero(new Error('The user aborted a request.'), {
        resumedFromOffset: 4 * 1024 * 1024,
      }),
      false,
    )
  })
})

describe('formatUploadErrorMessage', () => {
  it('rewrites bare internal_server_error for the modal', () => {
    const msg = formatUploadErrorMessage(new Error('internal_server_error'))
    assert.match(msg, /Upload failed on the server/i)
    assert.doesNotMatch(msg, /^internal_server_error$/i)
  })

  it('rewrites NoChanges after a no-op merge', () => {
    const msg = formatUploadErrorMessage(new Error('NoChanges'))
    assert.match(msg, /already has the same content/i)
  })

  it('rewrites hash_mismatch with no-override wording (#169)', () => {
    const msg = formatUploadErrorMessage(new Error('hash_mismatch'))
    assert.match(msg, /SHA-256 does not match/i)
    assert.match(msg, /no override/i)
  })
})

describe('sameOxenContentHash', () => {
  it('matches tip meta hashes that keep leading zeros', () => {
    assert.equal(normalizeOxenContentHash('00abc'), 'abc')
    assert.equal(sameOxenContentHash('abc', '00abc'), true)
    assert.equal(sameOxenContentHash('abc', 'abd'), false)
    assert.equal(sameOxenContentHash('', 'abc'), false)
  })
})
