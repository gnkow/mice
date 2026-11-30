import { hasRepoPermission } from '../../authz/index.js'
import { readRepository } from '../../authz/index.js'
import type { SessionUser } from '../../authentication/principal.js'
import { resolveSignatureCoveringCommit } from './signatureRevoke.js'
import { buildSignedRecordReport } from './signedRecordReport.js'
import { json, type HttpOutcome, type JsonOutcome } from './httpOutcome.js'

export async function coveringSignatureUseCase(input: {
  user: SessionUser
  ns: string
  repoName: string
  commitId: string
}): Promise<JsonOutcome> {
  const { user, ns, repoName, commitId } = input
  if (!(await hasRepoPermission(user, ns, repoName, 'read')).ok) {
    return json(403, { error: 'Forbidden' })
  }
  const repo = await readRepository(ns, repoName)
  if (!repo) return json(404, { error: 'Not found' })
  const sig = await resolveSignatureCoveringCommit({
    repositoryId: repo.id,
    namespace: ns,
    repo: repoName,
    commitId,
  })
  return json(200, { signature: sig })
}

export async function signedRecordReportUseCase(input: {
  user: SessionUser
  ns: string
  repoName: string
  format?: string | null
}): Promise<HttpOutcome> {
  const { user, ns, repoName, format } = input
  if (!(await hasRepoPermission(user, ns, repoName, 'read')).ok) {
    return json(403, { error: 'Forbidden' })
  }
  const report = await buildSignedRecordReport(`${ns}/${repoName}`)
  if (format === 'pdf') {
    return {
      raw: new Response(new Uint8Array(report.pdf), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="signed-record.pdf"',
        },
      }),
    }
  }
  return json(200, { report })
}

export async function listSignaturesUseCase(input: {
  user: SessionUser
  ns: string
  repoName: string
}): Promise<JsonOutcome> {
  const { user, ns, repoName } = input
  if (!(await hasRepoPermission(user, ns, repoName, 'read')).ok) {
    return json(403, { error: 'Forbidden' })
  }
  const { signatureStore } = await import('../../authentication/signing.js')
  const store = await signatureStore()
  const indexed = await store.find({ repo: `${ns}/${repoName}` })
  const signatures = []
  for (const row of indexed) {
    const found = await store.get(row.id)
    if (!found) continue
    const revs = await store.listRevocations(row.id)
    const reverts = await store.listRevocationReverts(row.id)
    const revertedIds = new Set(reverts.map((r) => r.revocationId))
    const unreverted = revs.filter((r) => !revertedIds.has(r.id))
    signatures.push({
      id: found.record.id,
      meaning: found.record.meaning,
      signedAt: found.record.signedAt,
      signer: found.record.signer,
      binding: found.record.binding,
      changeControlId: found.record.changeControlId,
      revoked: unreverted.length > 0,
      revocationCount: revs.length,
      revocationRevertCount: reverts.length,
      unrevertedRevocationIds: unreverted.map((r) => r.id),
    })
  }
  signatures.sort((a, b) => (a.signedAt < b.signedAt ? 1 : -1))
  return json(200, { signatures })
}
