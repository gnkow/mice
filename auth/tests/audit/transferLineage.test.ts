import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { EMPTY_AUDIT_CHANGE } from '../../src/packages/audit/lib/auditChange.js'
import type { AuditEvent } from '../../src/packages/audit/lib/auditTypes.js'
import {
  buildChunkedUploadManifest,
  digestTransferManifest,
  transferLineageDetail,
} from '../../src/packages/audit/lib/transferManifest.js'
import {
  projectOutcomeWithTransferLineage,
} from '../../src/packages/audit/lib/transferLineage.js'
import {
  clearAuditQueryIndexDrift,
  queryAuditQueryIndex,
} from '../../src/packages/audit/lib/auditQueryIndex.js'
import { queryLineage, validateArity } from '../../src/packages/namespaces/lib/lineage.js'

/**
 * Seam: one transfer lineage op + manifest digest (#177).
 * Catches: digest stability; arity; projection+lineage share a txn (fail together).
 * Misses: HTTP complete wiring (transferLineage.http.test).
 */

const actor = {
  sub: 'tl-a',
  iss: 'test',
  email: 'tl@example.com',
  name: 'Transfer Lin',
}

function ev(partial: Partial<AuditEvent> & Pick<AuditEvent, 'id' | 'action'>): AuditEvent {
  return {
    ts: '2026-06-01T12:00:00.000Z',
    actor,
    via: 'session',
    method: 'POST',
    path: '/x',
    status: 200,
    resource_uri: `action:${partial.action}`,
    schema_version: 2,
    change: EMPTY_AUDIT_CHANGE,
    namespace: 'tl-ns',
    repo: 'r',
    ...partial,
  }
}

describe('transfer lineage (#177)', () => {
  it('digests a stable transfer_manifest reference', () => {
    const digest = createHash('sha256').update('body').digest('hex')
    const m = buildChunkedUploadManifest({
      path: 'incoming/a.bin',
      sha256: digest,
      clientAsserted: { name: 'a.bin', mtime: '2024-01-01T00:00:00.000Z' },
    })
    const expected = createHash('sha256')
      .update(
        JSON.stringify({
          schema: m.schema,
          kind: m.kind,
          files: [
            {
              path: 'incoming/a.bin',
              sha256: digest,
              client_asserted: {
                name: 'a.bin',
                mtime: '2024-01-01T00:00:00.000Z',
              },
            },
          ],
        }),
        'utf8',
      )
      .digest('hex')
    assert.equal(digestTransferManifest(m), expected)
    assert.deepEqual(transferLineageDetail(m), {
      transfer_manifest_digest: expected,
      transfer_manifest_schema: m.schema,
      transfer_manifest_kind: 'chunked_upload',
      file_count: 1,
    })
  })

  it('allows transfer kind with empty inputs and outputs', () => {
    assert.equal(validateArity('transfer', [], []), null)
  })

  it('projects Outcome index and transfer lineage in one txn', async () => {
    await clearAuditQueryIndexDrift()
    const digest = createHash('sha256').update('joint').digest('hex')
    const manifest = buildChunkedUploadManifest({ path: 'f.bin', sha256: digest })
    const event = ev({ id: 'tl-joint-1', action: 'file.write', phase: 'outcome' })

    const op = await projectOutcomeWithTransferLineage({
      event,
      ledgerSeq: 9001,
      namespace: 'tl-ns',
      repo: 'r',
      branch: 'main',
      actor,
      via: 'session',
      auditEventId: event.id,
      commitId: 'c-joint',
      manifest,
    })

    assert.equal(op.kind, 'transfer')
    assert.equal(op.inputs.length, 0)
    assert.equal(op.outputs.length, 0)
    assert.equal(op.detail?.transfer_manifest_digest, digestTransferManifest(manifest))
    assert.equal(op.detail?.file_count, 1)
    assert.equal(op.auditEventId, event.id)

    const indexed = await queryAuditQueryIndex({ namespace: 'tl-ns' })
    assert.ok(indexed?.some((e) => e.id === 'tl-joint-1'))

    const { operations } = await queryLineage({
      namespace: 'tl-ns',
      repo: 'r',
      kind: 'transfer',
    })
    assert.equal(operations.length, 1)
    assert.equal(operations[0]!.id, op.id)
  })

  it('rolls back projection when lineage write fails (fail-closed together)', async () => {
    await clearAuditQueryIndexDrift()
    const digest = createHash('sha256').update('fail').digest('hex')
    const manifest = buildChunkedUploadManifest({ path: 'x.bin', sha256: digest })
    const event = ev({ id: 'tl-fail-1', action: 'import.zip', phase: 'outcome' })

    await assert.rejects(
      () =>
        projectOutcomeWithTransferLineage({
          event,
          ledgerSeq: 9002,
          namespace: 'tl-ns',
          repo: 'r',
          actor,
          via: 'session',
          auditEventId: event.id,
          manifest,
          // Force lineage put to fail inside the shared txn.
          putLineage: async () => {
            throw new Error('lineage unavailable')
          },
        }),
      /lineage unavailable/,
    )

    const indexed = await queryAuditQueryIndex({ namespace: 'tl-ns', action: 'import.zip' })
    assert.ok(!indexed?.some((e) => e.id === 'tl-fail-1'))

    const { operations } = await queryLineage({
      namespace: 'tl-ns',
      repo: 'r',
      kind: 'transfer',
    })
    assert.ok(!operations.some((o) => o.auditEventId === 'tl-fail-1'))
  })
})
