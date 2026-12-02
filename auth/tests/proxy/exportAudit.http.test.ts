import '../../src/db/testSchema.js'
import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, describe, it } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { isolatedAuth } from '../../src/packages/shared/lib/testSupport.js'
import { prepareExportUntilReady } from './exportPrepareHelper.js'

/**
 * Seam: successful export is audited; size threshold alerts (#180).
 * Catches: audit event size_bytes + manifest_digest; notify on size trip.
 * Misses: prepared artifact packaging (#181).
 */
const iso = isolatedAuth({ OXEN_UPSTREAM: 'http://oxen.invalid' })
after(() => iso.restore())

const { proxyToOxen, setUpstreamFetch } = await import('../../src/packages/proxy/lib/proxy.js')
const { preparePrincipal } = await import('../../src/packages/authz/lib/authz.js')
const { createNamespaceAuthz } = await import('../../src/packages/authz/lib/authzNamespaceStore.js')
const { setRepoCollaborator } = await import('../../src/packages/authz/lib/authzCollaboratorStore.js')
const { queryAudit } = await import('../../src/packages/audit/lib/audit.js')
const {
  initExportAlert,
  resetExportRateWindow,
} = await import('../../src/packages/audit/lib/exportAudit.js')
const { resetPreparedExportStore } = await import(
  '../../src/packages/proxy/lib/exportPreparedStore.js'
)

const reader = iso.person('export-audit-reader')
await preparePrincipal(iso.admin)
await preparePrincipal(reader)
await iso.grantRole(reader, 'user')
assert.equal((await createNamespaceAuthz(iso.admin, 'expaudit', 'none')).ok, true)
await setRepoCollaborator('expaudit', 'r', reader, 'read')

const PIN = 'abcdef0123456789abcdef0123456789'
const ZIP = new Uint8Array([1, 2, 3, 4, 5])
let restoreUpstream: () => void = () => {}
let notified: unknown[] = []

beforeEach(() => {
  resetPreparedExportStore({ rootDir: mkdtempSync(join(tmpdir(), 'mice-export-')) })
  notified = []
  resetExportRateWindow()
  process.env.EXPORT_ALERT_SIZE_BYTES = '5'
  process.env.EXPORT_ALERT_RATE_COUNT = '0' // size-only for this suite
  initExportAlert({
    listAdmins: async () => [{ iss: 'iss', sub: 'admin-export' }],
    notify: async (event) => {
      notified.push(event)
    },
    now: () => Date.parse('2026-12-02T13:00:00.000Z'),
  })
  restoreUpstream = setUpstreamFetch(async (url) => {
    const href = String(url)
    if (href.includes('/branches/')) {
      return new Response(
        JSON.stringify({ status: 'ok', branch: { name: 'main', commit_id: PIN } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (href.includes('/dir/')) {
      return new Response(
        JSON.stringify({
          status: 'success',
          dir: { size: ZIP.byteLength },
          entries: [{ filename: 'a.txt', is_dir: false, size: ZIP.byteLength }],
          page_number: 1,
          total_pages: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(ZIP, {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-length': String(ZIP.byteLength),
      },
    })
  })
})
afterEach(() => {
  restoreUpstream()
  delete process.env.EXPORT_ALERT_SIZE_BYTES
  delete process.env.EXPORT_ALERT_RATE_COUNT
  resetExportRateWindow()
  resetPreparedExportStore()
})

function appFor(user: typeof reader) {
  const app = new Hono()
  app.all('/api/*', (c) => proxyToOxen(c, { user, via: 'session' }))
  return app
}

describe('export audit HTTP (#180)', () => {
  it('appends an audit event with size and manifest digest', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/expaudit/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200, await res.text())
    const preparedSize = Number(res.headers.get('content-length'))
    assert.ok(preparedSize > ZIP.byteLength)
    const { events } = await queryAudit({ action: 'export', namespace: 'expaudit', limit: 10 })
    const hit = events.find((e) => e.repo === 'r' && e.detail && (e.detail as { pin?: string }).pin === PIN)
    assert.ok(hit, JSON.stringify(events.map((e) => ({ action: e.action, detail: e.detail }))))
    const detail = hit!.detail as {
      size_bytes: number
      manifest_digest: string
      file_count: number
      alert_size?: boolean
    }
    // #181: audit size is the prepared artifact the client received.
    assert.equal(detail.size_bytes, preparedSize)
    assert.match(detail.manifest_digest, /^[0-9a-f]{64}$/)
    assert.equal(detail.file_count, 1)
    assert.equal(detail.alert_size, true)
  })

  it('notifies admins when the size threshold trips', async () => {
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/expaudit/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    assert.equal(notified.length, 1)
    const event = notified[0] as { category: string; summary: string }
    assert.equal(event.category, 'security')
    assert.match(event.summary, /size \d+/)
  })

  it('audits prepared artifact size when upstream Content-Length is absent', async () => {
    restoreUpstream()
    restoreUpstream = setUpstreamFetch(async (url) => {
      const href = String(url)
      if (href.includes('/dir/')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            dir: { size: 42 },
            entries: [{ filename: 'a.txt', is_dir: false, size: 42 }],
            page_number: 1,
            total_pages: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(ZIP, {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      })
    })
    process.env.EXPORT_ALERT_SIZE_BYTES = '0'
    const headers = await iso.sessionHeaders(reader)
    const app = appFor(reader)
    const path = `/api/repos/expaudit/r/export/download/${PIN}`
    await prepareExportUntilReady(app, path, headers)
    const res = await app.request(path, { method: 'GET', headers })
    assert.equal(res.status, 200, await res.text())
    const preparedSize = Number(res.headers.get('content-length'))
    assert.ok(preparedSize > ZIP.byteLength)
    const { events } = await queryAudit({ action: 'export', namespace: 'expaudit', limit: 20 })
    const hit = events.find(
      (e) =>
        (e.detail as { manifest_digest?: string; size_bytes?: number })?.size_bytes ===
        preparedSize,
    )
    assert.ok(hit, JSON.stringify(events.map((e) => e.detail)))
  })
})
