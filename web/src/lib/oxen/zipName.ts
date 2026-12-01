/** True when the path or filename ends in `.zip` (case-insensitive). */
export function isZipFilename(name: string): boolean {
  return /\.zip$/i.test(name.trim())
}
