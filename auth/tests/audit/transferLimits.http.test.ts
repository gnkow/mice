import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { Hono } from 'hono'
import { isolatedAuth, regulatedMutationHeaders } from '../../src/packages/shared/lib/testSupport.js'

/**
 * Seam: GET/PUT/reset /auth/admin/transfer-limits (#183).
 * Catches: admin gate; Settings persist; instance.settings.update audit action.
 */
const iso = isolatedAuth()
after(() => iso.restore())

const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { maybeBootstrapInstanceAdmin } = await import(
  '../../src/packages/authz/lib/authzInstanceStore.js'
)
const { registerTransferLimitsRoutes } = await import(
  '../../src/packages/audit/lib/transferLimitsRoutes.js'
)
const { auditMutation } = await import('../../src/packages/audit/lib/auditMutation.js')
const { productDefaultTransferLimits } = await import(
  '../../src/packages/audit/lib/transferLimits.js'
)

const admin = iso.admin
await preparePrincipal(admin)
await maybeBootstrapInstanceAdmin(admin)

function app() {
  const h = new Hono()
  registerTransferLimitsRoutes(h, { audit: auditMutation })
  return h
}

describe('transfer-limits admin HTTP (#183)', () => {
  it('GET returns limits; PUT persists; reset restores defaults', async () => {
    const headers = await iso.sessionHeaders(admin)
    const getRes = await app().request('/auth/admin/transfer-limits', { headers })
    const getText = await getRes.text()
    assert.equal(getRes.status, 200, getText)
    const got = JSON.parse(getText) as { nsMaxConcurrentUploads: number }
    assert.equal(typeof got.nsMaxConcurrentUploads, 'number')

    const body = {
      ...productDefaultTransferLimits(),
      nsStorageQuotaBytes: 2048,
      nsMaxConcurrentUploads: 3,
      repoMaxConcurrentUploads: 3,
    }
    const path = '/auth/admin/transfer-limits'
    const mutHeaders = await regulatedMutationHeaders(admin, {
      method: 'PUT',
      path,
      body,
      reason: 'Lower namespace upload storage for assay staging',
    })
    const putRes = await app().request(path, {
      method: 'PUT',
      headers: { ...mutHeaders, ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const putText = await putRes.text()
    assert.equal(putRes.status, 200, putText)
    const saved = JSON.parse(putText) as {
      nsStorageQuotaBytes: number | null
      usingDefaults: boolean
    }
    assert.equal(saved.nsStorageQuotaBytes, 2048)
    assert.equal(saved.usingDefaults, false)

    const again = await app().request('/auth/admin/transfer-limits', { headers })
    const againBody = JSON.parse(await again.text()) as { nsStorageQuotaBytes: number | null }
    assert.equal(againBody.nsStorageQuotaBytes, 2048)

    const resetPath = '/auth/admin/transfer-limits/reset'
    const resetHeaders = await regulatedMutationHeaders(admin, {
      method: 'POST',
      path: resetPath,
      body: undefined,
      reason: 'Restore default upload transfer limits after staging trial',
    })
    const resetRes = await app().request(resetPath, {
      method: 'POST',
      headers: { ...resetHeaders, ...headers },
    })
    const resetText = await resetRes.text()
    assert.equal(resetRes.status, 200, resetText)
    const resetBody = JSON.parse(resetText) as {
      nsStorageQuotaBytes: number | null
      nsMaxConcurrentUploads: number
      usingDefaults: boolean
    }
    assert.equal(resetBody.nsStorageQuotaBytes, null)
    assert.equal(resetBody.nsMaxConcurrentUploads, 5)
    assert.equal(resetBody.usingDefaults, true)
  })
})
