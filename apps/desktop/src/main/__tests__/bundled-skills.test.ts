import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { resolveBundledSkillsDir } from '../bundled-skills'

const manifestPath = join('psd-layer-canvas-assistant', 'manifest.json')

describe('bundled skills directory resolution', () => {
  it('uses the packaged server resources path when the app is packaged', () => {
    const result = resolveBundledSkillsDir({
      packaged: true,
      resourcesPath: '/Applications/agent2live.app/Contents/Resources',
      appPath: '/Applications/agent2live.app/Contents/Resources/app.asar',
      dirname: '/Applications/agent2live.app/Contents/Resources/app.asar/out/main',
      exists: () => false
    })
    expect(result).toBe('/Applications/agent2live.app/Contents/Resources/server/skills')
  })

  it('finds the repository skills directory from the development app path', () => {
    const appPath = '/repo/apps/desktop'
    const bundled = join('/repo', 'skills')
    const result = resolveBundledSkillsDir({
      packaged: false,
      resourcesPath: '/unused',
      appPath,
      dirname: '/repo/apps/desktop/out/main',
      exists: (path) => path === join(bundled, manifestPath)
    })
    expect(result).toBe(bundled)
  })

  it('returns null in development when no bundled manifest exists', () => {
    const result = resolveBundledSkillsDir({
      packaged: false,
      resourcesPath: '/unused',
      appPath: '/repo/apps/desktop',
      dirname: '/repo/apps/desktop/out/main',
      exists: () => false
    })
    expect(result).toBeNull()
  })
})
