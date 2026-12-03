import type { Hono } from 'hono'
import { instanceGate } from '../../authz/http.js'
import type { AuditDep } from '../../shared/index.js'
import { guarded } from '../../authentication/session.js'
import { requireAuditChange } from './auditChange.js'
import { captureBefore } from './auditCapture.js'
import {
  getTransferLimits,
  normalizeTransferLimitsBody,
  resetTransferLimitsToDefaults,
  setTransferLimits,
  transferLimitsSnapshot,
} from './transferLimits.js'

const adminOnly = instanceGate('instance.admin')

/** Instance admin: NS/REPO upload storage + concurrent + max-bytes + zip unpack caps (#183, #174). */
export function registerTransferLimitsRoutes(app: Hono, { audit }: AuditDep): void {
  app.get('/auth/admin/transfer-limits', guarded({ gate: adminOnly }, async ({ c }) => {
    return c.json(await getTransferLimits())
  }))

  app.put(
    '/auth/admin/transfer-limits',
    guarded(
      {
        mutates: true,
        action: 'instance.settings.update',
        reason: true,
        gate: adminOnly,
        body: 'json',
      },
      async ({ c, user, body }) => {
        const before = await captureBefore(() => getTransferLimits())
        const normalized = normalizeTransferLimitsBody(body)
        if ('error' in normalized) return c.json({ error: normalized.error }, 400)
        const state = await setTransferLimits(normalized)
        await audit(c, user, 'session', {
          action: 'instance.settings.update',
          change: requireAuditChange(
            transferLimitsSnapshot(before),
            transferLimitsSnapshot(state),
          ),
          message: 'Updated upload transfer limits',
          detail: { area: 'transfer_limits', ...transferLimitsSnapshot(state) },
        })
        return c.json(state)
      },
    ),
  )

  app.post(
    '/auth/admin/transfer-limits/reset',
    guarded(
      {
        mutates: true,
        action: 'instance.settings.update',
        reason: true,
        gate: adminOnly,
      },
      async ({ c, user }) => {
        const before = await captureBefore(() => getTransferLimits())
        const state = await resetTransferLimitsToDefaults()
        await audit(c, user, 'session', {
          action: 'instance.settings.update',
          change: requireAuditChange(
            transferLimitsSnapshot(before),
            transferLimitsSnapshot(state),
          ),
          message: 'Restored default upload transfer limits',
          detail: { area: 'transfer_limits', reset: true },
        })
        return c.json(state)
      },
    ),
  )
}
