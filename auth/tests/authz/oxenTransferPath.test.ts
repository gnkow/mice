import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  authzActionForTransfer,
  classifyCommitsTransfer,
  classifyVersionsTransfer,
  isTransferWriteAuthz,
} from '../../src/packages/authz/lib/oxenTransferPath.js'
import { interpretRequest } from '../../src/packages/authentication/lib/session/requestInterpretation.js'
import { authorizeApiRequest } from '../../src/packages/authz/lib/authz.js'
import { preparePrincipal } from '../../src/packages/authz/lib/authz.js'
import { createNamespaceAuthz } from '../../src/packages/authz/lib/authzNamespaceStore.js'
import { setRepoCollaborator } from '../../src/packages/authz/lib/authzCollaboratorStore.js'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: oxen transfer path classifier + Write floor (#162).
 * Catches: create / chunk / complete phases; writer allow / reader deny.
 * Misses: UI; zip import (#163).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })

describe('oxenTransferPath (#162)', () => {
  it('classifies commits/upload as create transport', () => {
    const c = classifyCommitsTransfer('POST', ['commits', 'upload'])
    assert.ok(c && c !== 'unclassified')
    assert.equal(c.action, 'commit.upload')
    assert.equal(c.phase, 'create')
  })

  it('classifies commits/:id/complete as complete', () => {
    const c = classifyCommitsTransfer('POST', ['commits', 'abc', 'complete'])
    assert.ok(c && c !== 'unclassified')
    assert.equal(c.action, 'commit.publish')
    assert.equal(c.phase, 'complete')
  })

  it('classifies versions/:id/chunks as chunk', () => {
    const c = classifyVersionsTransfer('PUT', ['versions', 'v1', 'chunks'])
    assert.ok(c && c !== 'unclassified')
    assert.equal(c.action, 'commit.upload')
    assert.equal(c.phase, 'chunk')
    assert.equal(c.detail?.upload_id, 'v1')
  })

  it('classifies versions/:id/create and complete with upload_id (#167)', () => {
    const create = classifyVersionsTransfer('POST', ['versions', 'v1', 'create'])
    assert.ok(create && create !== 'unclassified')
    assert.equal(create.action, 'commit.upload')
    assert.equal(create.phase, 'create')
    assert.equal(create.detail?.upload_id, 'v1')

    const complete = classifyVersionsTransfer('POST', ['versions', 'v1', 'complete'])
    assert.ok(complete && complete !== 'unclassified')
    assert.equal(complete.action, 'commit.upload')
    assert.equal(complete.phase, 'complete')
    assert.equal(complete.detail?.upload_id, 'v1')
  })

  it('classifies versions/uploads begin and parts as transfer Write', () => {
    const begin = classifyVersionsTransfer('POST', ['versions', 'uploads'])
    assert.ok(begin && begin !== 'unclassified')
    assert.equal(begin.action, 'commit.upload')
    assert.equal(begin.phase, 'create')
    const part = classifyVersionsTransfer('PUT', [
      'versions',
      'uploads',
      'uid',
      'parts',
      '1',
    ])
    assert.ok(part && part !== 'unclassified')
    assert.equal(part.action, 'commit.upload')
    assert.equal(part.phase, 'chunk')
  })

  it('maps transfer mutations to authz push (Write floor)', () => {
    assert.equal(
      authzActionForTransfer('POST', '/api/repos/n/r/commits/upload', 'commit.upload'),
      'push',
    )
    assert.equal(
      authzActionForTransfer('PUT', '/api/repos/n/r/versions/v1/chunks', 'commit.upload'),
      'push',
    )
    assert.equal(
      authzActionForTransfer('POST', '/api/repos/n/r/commits/abc/complete', 'commit.publish'),
      'push',
    )
    assert.equal(isTransferWriteAuthz('push'), true)
  })

  it('interpretRequest keeps Write floor for create, chunk, and complete', () => {
    const rows: Array<[string, string]> = [
      ['POST', '/api/repos/n/r/commits/upload'],
      ['PUT', '/api/repos/n/r/versions/v1/chunks'],
      ['POST', '/api/repos/n/r/commits/abc/complete'],
    ]
    for (const [method, path] of rows) {
      const r = interpretRequest(method, path)
      assert.equal(r.authzAction, 'push', path)
      assert.equal(r.minRole, 'write', path)
      assert.equal(r.recognized, true, path)
    }
  })

  it('interpretRequest plumbs transferPhase and upload_id (#167/#189)', () => {
    const create = interpretRequest('POST', '/api/repos/n/r/versions/v1/create')
    assert.equal(create.transferPhase, 'create')
    assert.equal(create.detail?.upload_id, 'v1')
    const chunk = interpretRequest('PUT', '/api/repos/n/r/versions/v1/chunks')
    assert.equal(chunk.transferPhase, 'chunk')
    const complete = interpretRequest('POST', '/api/repos/n/r/versions/v1/complete')
    assert.equal(complete.transferPhase, 'complete')
    assert.equal(complete.detail?.upload_id, 'v1')
    const cancel = interpretRequest('POST', '/api/repos/n/r/versions/v1/cancel')
    assert.equal(cancel.transferPhase, 'cancel')
    assert.equal(cancel.detail?.upload_id, 'v1')
    assert.equal(cancel.authzAction, 'push')
  })

  it('Write collaborator may transfer; Read may not', async () => {
    const writer = iso.person('xfer-writer')
    const reader = iso.person('xfer-reader')
    await preparePrincipal(iso.admin)
    await preparePrincipal(writer)
    await iso.grantRole(writer, 'user')
    await preparePrincipal(reader)
    await iso.grantRole(reader, 'user')
    assert.equal((await createNamespaceAuthz(iso.admin, 'xfer', 'none')).ok, true)
    await setRepoCollaborator('xfer', 'r', writer, 'write')
    await setRepoCollaborator('xfer', 'r', reader, 'read')

    const routes: Array<[string, string]> = [
      ['POST', '/api/repos/xfer/r/commits/upload'],
      ['PUT', '/api/repos/xfer/r/versions/v1/chunks'],
      ['POST', '/api/repos/xfer/r/commits/abc/complete'],
    ]
    for (const [method, pathname] of routes) {
      const w = await authorizeApiRequest({ user: writer, via: 'session', method, pathname })
      assert.equal(w.allow, true, `writer ${method} ${pathname}`)
      const r = await authorizeApiRequest({ user: reader, via: 'session', method, pathname })
      assert.equal(r.allow, false, `reader ${method} ${pathname}`)
    }
  })
})
