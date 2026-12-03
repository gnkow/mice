/**
 * Special zip entry classification for #175 (Q12).
 *
 * Symlinks, absolute / parent-relative paths, and case-only name collisions are
 * refused before oxen unpacks.
 */

export type ZipSpecialEntryClass =
  | 'symlink'
  | 'absolute_path'
  | 'parent_path'
  | 'case_collision'

export type ZipSpecialEntryCode =
  | 'zip_symlink'
  | 'zip_absolute_path'
  | 'zip_parent_path'
  | 'zip_case_collision'

const UNIX_HOST = 3
const S_IFMT = 0o170000
const S_IFLNK = 0o120000

export function zipSpecialCode(entryClass: ZipSpecialEntryClass): ZipSpecialEntryCode {
  switch (entryClass) {
    case 'symlink':
      return 'zip_symlink'
    case 'absolute_path':
      return 'zip_absolute_path'
    case 'parent_path':
      return 'zip_parent_path'
    case 'case_collision':
      return 'zip_case_collision'
  }
}

/**
 * Unix symlink when version-made-by host is Unix and mode is S_IFLNK.
 * `versionMadeBy` / `externalAttrs` are central-directory fields.
 */
export function isZipSymlinkEntry(versionMadeBy: number, externalAttrs: number): boolean {
  const host = (versionMadeBy >> 8) & 0xff
  if (host !== UNIX_HOST) return false
  const mode = (externalAttrs >>> 16) & 0xffff
  return (mode & S_IFMT) === S_IFLNK
}

/**
 * Absolute or drive-letter absolute path (POSIX `/…`, Windows `\…` or `C:\…`).
 */
export function isZipAbsolutePath(name: string): boolean {
  if (name.startsWith('/') || name.startsWith('\\')) return true
  // Windows drive: C:/ or C:\
  if (/^[A-Za-z]:[\\/]/.test(name)) return true
  return false
}

/**
 * Parent-relative segment (`..`) anywhere in the path (slash or backslash).
 */
export function isZipParentRelativePath(name: string): boolean {
  const segments = name.split(/[/\\]/)
  return segments.some((s) => s === '..')
}

/** Classify a single entry path / symlink attrs. Null when ordinary. */
export function classifyZipSpecialEntry(input: {
  name: string
  versionMadeBy: number
  externalAttrs: number
}): { entryClass: ZipSpecialEntryClass; detail: string } | null {
  if (isZipSymlinkEntry(input.versionMadeBy, input.externalAttrs)) {
    return {
      entryClass: 'symlink',
      detail: `Zip entry "${input.name}" is a symlink`,
    }
  }
  if (isZipAbsolutePath(input.name)) {
    return {
      entryClass: 'absolute_path',
      detail: `Zip entry "${input.name}" uses an absolute path`,
    }
  }
  if (isZipParentRelativePath(input.name)) {
    return {
      entryClass: 'parent_path',
      detail: `Zip entry "${input.name}" contains a parent-relative path segment`,
    }
  }
  return null
}

/**
 * Case-insensitive name collision among file entries (directories excluded).
 * Returns the first colliding pair when found.
 */
export function findZipCaseCollision(
  names: string[],
): { a: string; b: string } | null {
  const seen = new Map<string, string>()
  for (const name of names) {
    const key = name.toLowerCase()
    const prior = seen.get(key)
    if (prior != null && prior !== name) {
      return { a: prior, b: name }
    }
    if (prior == null) seen.set(key, name)
  }
  return null
}
