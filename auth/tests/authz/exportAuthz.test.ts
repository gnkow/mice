import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { exportAllowedBySeats } from '../../src/packages/authz/lib/exportAuthz.ts'

describe('exportAllowedBySeats (#164)', () => {
  it('allows predefined Read+ by default', () => {
    assert.equal(
      exportAllowedBySeats({
        hasPredefinedReadOrAbove: true,
        customRolesGrantExport: false,
      }),
      true,
    )
  })

  it('allows custom roles only when they grant the export fine', () => {
    assert.equal(
      exportAllowedBySeats({
        hasPredefinedReadOrAbove: false,
        customRolesGrantExport: true,
      }),
      true,
    )
    assert.equal(
      exportAllowedBySeats({
        hasPredefinedReadOrAbove: false,
        customRolesGrantExport: false,
      }),
      false,
    )
  })
})
