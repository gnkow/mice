import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BodyTooLargeError,
  CHUNK_BODY_MAX_BYTES,
  ZIP_IMPORT_BODY_MAX_BYTES,
  collectBytesWithLimit,
  contentLengthExceedsLimit,
  enforceByteLimit,
  maxBytesForTransferKind,
  parseContentLength,
  transferBodyKind,
} from '../../src/packages/proxy/lib/transferBodyLimits.js'

/**
 * Seam: transfer body size caps (#166).
 * Catches: Content-Length early refuse; stream byte counting; route classification.
 * Misses: proxy wiring / 413 response shape (see transferBodyLimit.http.test.ts).
 */
describe('transferBodyLimits (#166)', () => {
  it('classifies chunk PUT and zip import multipart', () => {
    assert.equal(
      transferBodyKind(
        'PUT',
        '/api/repos/n/r/versions/abc/chunks',
        'application/octet-stream',
      ),
      'chunk',
    )
    assert.equal(
      transferBodyKind(
        'POST',
        '/api/repos/n/r/import/upload/wip/dir',
        'multipart/form-data; boundary=x',
      ),
      'zip_import',
    )
    assert.equal(
      transferBodyKind('POST', '/api/repos/n/r/file/main/a.txt', 'multipart/form-data'),
      null,
    )
  })

  it('uses 8 MiB for chunks and 512 MiB for zip import', () => {
    assert.equal(maxBytesForTransferKind('chunk'), CHUNK_BODY_MAX_BYTES)
    assert.equal(CHUNK_BODY_MAX_BYTES, 8 * 1024 * 1024)
    assert.equal(maxBytesForTransferKind('zip_import'), ZIP_IMPORT_BODY_MAX_BYTES)
    assert.equal(ZIP_IMPORT_BODY_MAX_BYTES, 512 * 1024 * 1024)
  })

  it('detects Content-Length over the cap before any read', () => {
    assert.equal(parseContentLength('100'), 100)
    assert.equal(parseContentLength(undefined), null)
    assert.equal(contentLengthExceedsLimit(CHUNK_BODY_MAX_BYTES + 1, CHUNK_BODY_MAX_BYTES), true)
    assert.equal(contentLengthExceedsLimit(CHUNK_BODY_MAX_BYTES, CHUNK_BODY_MAX_BYTES), false)
    assert.equal(contentLengthExceedsLimit(null, CHUNK_BODY_MAX_BYTES), false)
  })

  it('collectBytesWithLimit accepts bodies at the cap and refuses one byte over', async () => {
    const ok = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(4))
        c.close()
      },
    })
    const bytes = await collectBytesWithLimit(ok, 4)
    assert.equal(bytes.byteLength, 4)

    const over = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(3))
        c.enqueue(new Uint8Array(2))
        c.close()
      },
    })
    await assert.rejects(
      () => collectBytesWithLimit(over, 4),
      (err: unknown) => err instanceof BodyTooLargeError && err.maxBytes === 4,
    )
  })

  it('enforceByteLimit errors the stream when the cap is crossed', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(2))
        c.enqueue(new Uint8Array(2))
        c.close()
      },
    })
    const limited = enforceByteLimit(source, 3)
    const reader = limited.getReader()
    await reader.read()
    await assert.rejects(() => reader.read(), (err: unknown) => err instanceof BodyTooLargeError)
  })
})
