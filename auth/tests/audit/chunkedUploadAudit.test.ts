import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createMemoryUploadIntentStore,
  planTransferAudit,
  rememberUploadIntent,
  uploadAuditKey,
} from '../../src/packages/audit/lib/chunkedUploadAudit.js'

/**
 * Seam: chunked-upload audit plan (#167).
 * Catches: create→open Intent; chunk→skip; complete→link Outcome; missing Intent fallback.
 * Misses: proxy wiring (see HTTP); abandon sweep (see uploadAbandon.test).
 */
describe('planTransferAudit (#167)', () => {
  it('skips chunk PUTs', async () => {
    const plan = await planTransferAudit({
      transferPhase: 'chunk',
      uploadId: 'v1',
      namespace: 'n',
      repo: 'r',
    })
    assert.equal(plan.mode, 'skip')
  })

  it('opens Intent on create when upload id is known', async () => {
    const plan = await planTransferAudit({
      transferPhase: 'create',
      uploadId: 'v1',
      namespace: 'n',
      repo: 'r',
    })
    assert.deepEqual(plan, {
      mode: 'open_intent',
      key: uploadAuditKey('n', 'r', 'v1'),
    })
  })

  it('links complete to the remembered create Intent', async () => {
    const store = createMemoryUploadIntentStore()
    const key = uploadAuditKey('n', 'r', 'v1')
    await rememberUploadIntent(key, 'intent-1', store, { sha256Claim: 'a'.repeat(64) })
    const plan = await planTransferAudit({
      transferPhase: 'complete',
      uploadId: 'v1',
      namespace: 'n',
      repo: 'r',
      store,
    })
    assert.deepEqual(plan, {
      mode: 'link_outcome',
      intentId: 'intent-1',
      sha256Claim: 'a'.repeat(64),
    })
    // take is one-shot
    const again = await planTransferAudit({
      transferPhase: 'complete',
      uploadId: 'v1',
      namespace: 'n',
      repo: 'r',
      store,
    })
    assert.equal(again.mode, 'normal')
  })

  it('falls back to normal when complete has no open Intent', async () => {
    const plan = await planTransferAudit({
      transferPhase: 'complete',
      uploadId: 'missing',
      namespace: 'n',
      repo: 'r',
      store: createMemoryUploadIntentStore(),
    })
    assert.equal(plan.mode, 'normal')
  })

  it('uses normal for non-transfer phases', async () => {
    assert.equal((await planTransferAudit({})).mode, 'normal')
    assert.equal((await planTransferAudit({ transferPhase: 'read' })).mode, 'normal')
  })
})
