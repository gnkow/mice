import assert from 'node:assert/strict'
import type { Hono } from 'hono'

/** POST prepare and poll until ready (or fail). */
export async function prepareExportUntilReady(
  app: Hono,
  downloadPath: string,
  headers: HeadersInit,
): Promise<{ prepareId: string; pin: string; prepare: Record<string, unknown> }> {
  const preparePath = downloadPath.replace('/export/download/', '/export/prepare/')
  const started = await app.request(preparePath, { method: 'POST', headers })
  const startedBody = (await started.json()) as {
    prepare?: { id?: string; status?: string; pin?: string; error?: string }
    error?: { detail?: string }
  }
  assert.ok(
    started.status === 202 || started.status === 200,
    `prepare start ${started.status}: ${JSON.stringify(startedBody)}`,
  )
  const id = startedBody.prepare?.id
  assert.ok(id, JSON.stringify(startedBody))
  const nsRepo = downloadPath.match(/^\/api\/repos\/([^/]+)\/([^/]+)/)
  assert.ok(nsRepo)
  const statusPath = `/api/repos/${nsRepo[1]}/${nsRepo[2]}/export/prepare/${id}`
  const deadline = Date.now() + 10_000
  let prepare = startedBody.prepare!
  while (prepare.status !== 'ready' && prepare.status !== 'failed') {
    assert.ok(Date.now() < deadline, `prepare stuck: ${JSON.stringify(prepare)}`)
    await new Promise((r) => setTimeout(r, 25))
    const polled = await app.request(statusPath, { method: 'GET', headers })
    const body = (await polled.json()) as { prepare: typeof prepare }
    prepare = body.prepare
  }
  assert.equal(prepare.status, 'ready', JSON.stringify(prepare))
  return {
    prepareId: id!,
    pin: String(prepare.pin ?? ''),
    prepare: prepare as Record<string, unknown>,
  }
}
