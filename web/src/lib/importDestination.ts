/**
 * Import / upload destination steer (#173).
 * Tip-changing imports must not target validated branches; land on a writable
 * tip then open a merge request for signed merge onto validated.
 */

export type ImportDestination =
  | {
      kind: 'writable'
      /** Non-validated tip to land on. */
      branch: string
      writableBranches: string[]
    }
  | {
      kind: 'only_validated'
      branch: null
      writableBranches: []
      validatedBranches: string[]
    }

/**
 * Choose an import destination from live tips + validated set.
 * Prefers an explicitly requested non-validated branch; otherwise the first
 * writable tip (stable order of `allBranches`).
 */
export function resolveImportDestination(input: {
  requested?: string | null
  allBranches: readonly string[]
  validatedBranches: readonly string[]
}): ImportDestination {
  const validated = new Set(
    input.validatedBranches.map((b) => b.trim()).filter(Boolean),
  )
  const writableBranches = input.allBranches
    .map((b) => b.trim())
    .filter((b) => b && !validated.has(b))

  if (writableBranches.length === 0) {
    return {
      kind: 'only_validated',
      branch: null,
      writableBranches: [],
      validatedBranches: [...validated],
    }
  }

  const requested = input.requested?.trim() || ''
  const branch =
    requested && writableBranches.includes(requested)
      ? requested
      : writableBranches[0]!

  return { kind: 'writable', branch, writableBranches }
}

/** True when a named tip is in the validated set. */
export function isValidatedImportTarget(
  branch: string | null | undefined,
  validatedBranches: readonly string[],
): boolean {
  const name = branch?.trim()
  if (!name) return false
  return validatedBranches.some((b) => b.trim() === name)
}
