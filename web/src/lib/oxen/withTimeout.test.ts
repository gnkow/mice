import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { withTimeout } from './withTimeout.ts'

describe('withTimeout', () => {
  it('resolves when the promise wins the race', async () => {
    const value = await withTimeout(Promise.resolve(42), 1000, 'timed out')
    assert.equal(value, 42)
  })

  it('rejects with the timeout message when the promise is too slow', async () => {
    await assert.rejects(
      () =>
        withTimeout(
          new Promise(() => {
            /* never settles */
          }),
          20,
          'Workspace create timed out',
        ),
      /Workspace create timed out/,
    )
  })
})
