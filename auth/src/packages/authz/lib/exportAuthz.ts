/**
 * Withholdable bulk-archive export (#164 / Q21).
 *
 * Predefined Read+ seats include export by default. Custom repo roles with a
 * Read (or higher) base do **not** inherit export unless they list the `export`
 * fine permission — so operators can grant ordinary read without archive
 * exfiltration.
 */

export function exportAllowedBySeats(input: {
  hasPredefinedReadOrAbove: boolean
  customRolesGrantExport: boolean
}): boolean {
  return input.hasPredefinedReadOrAbove || input.customRolesGrantExport
}
