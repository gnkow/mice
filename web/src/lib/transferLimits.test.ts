import { describe, expect, it } from 'vitest'
import {
  bytesToDisplay,
  displayToBytes,
  parseConcurrentField,
  preferUnit,
} from './transferLimits'

describe('transferLimits display helpers (#183)', () => {
  it('maps empty to unlimited and units to bytes', () => {
    expect(displayToBytes('', 'GiB')).toEqual({ ok: true, bytes: null })
    expect(displayToBytes('2', 'MiB')).toEqual({ ok: true, bytes: 2 * 1024 * 1024 })
    expect(displayToBytes('0', 'B')).toEqual({ ok: true, bytes: 0 })
    expect(displayToBytes('-1', 'B').ok).toBe(false)
  })

  it('prefers GiB/MiB when divisible', () => {
    expect(preferUnit(null)).toBe('GiB')
    expect(preferUnit(1024 * 1024 * 1024)).toBe('GiB')
    expect(preferUnit(5 * 1024 * 1024)).toBe('MiB')
    expect(preferUnit(7)).toBe('B')
    expect(bytesToDisplay(2048 * 1024 * 1024, 'GiB')).toBe('2')
  })

  it('parses concurrent fields', () => {
    expect(parseConcurrentField('5')).toEqual({ ok: true, value: 5 })
    expect(parseConcurrentField('0')).toEqual({ ok: true, value: 0 })
    expect(parseConcurrentField('1.5').ok).toBe(false)
  })
})
