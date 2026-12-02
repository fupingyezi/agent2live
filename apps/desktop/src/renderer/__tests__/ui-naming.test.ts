import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOTS = ['apps/desktop/src/renderer', 'packages/ui-kit/src', 'docs/architecture']

const BUSINESS_DIALOG_PATTERNS = [
  /\b[A-Z][A-Za-z]*Dialog(?:Props)?\b/,
  /\bdialog(?:Saving|Error|Open)\b/,
  /[a-z]+-dialog\b/,
  /(?:components\/)?dialogs(?:\/|['"])/
]

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.(?:css|md|mjs|scss|ts|tsx)$/.test(entry.name) ? [path] : []
  })
}

describe('UI naming', () => {
  it('uses Modal for business overlays while preserving native dialog APIs', () => {
    const offenders = ROOTS.flatMap(sourceFiles).flatMap((path) => {
      const source = readFileSync(path, 'utf8')
      return BUSINESS_DIALOG_PATTERNS.some((pattern) => pattern.test(source)) ? [path] : []
    })

    expect(offenders).toEqual([])
  })
})
