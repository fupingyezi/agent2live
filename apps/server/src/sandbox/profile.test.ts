import { describe, expect, it } from 'vitest'
import { buildNodeArgs, buildSandboxProfile } from './profile'

const root = '/tmp/run-root'

describe('buildSandboxProfile', () => {
  it('denies by default and allows only the run root paths', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath: '/opt/node/bin/node', extraReadPaths: [] })
    expect(profile).toContain('(version 1)')
    expect(profile).toContain('(deny default)')
    expect(profile).toContain(`(allow process-exec (literal "/opt/node/bin/node"))`)
    expect(profile).toContain(`(subpath "${root}/input")`)
    expect(profile).toContain(`(subpath "${root}/output")`)
    expect(profile).toContain(`(subpath "${root}/evidence")`)
  })

  it('never allows network', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath: '/opt/node/bin/node', extraReadPaths: [] })
    expect(profile).not.toContain('network')
  })

  it('includes extra read paths for host libraries', () => {
    const profile = buildSandboxProfile({
      runRoot: root,
      nodePath: '/opt/node/bin/node',
      extraReadPaths: ['/app/node_modules/sharp']
    })
    expect(profile).toContain('(subpath "/app/node_modules/sharp")')
  })

  it('rejects paths containing quotes', () => {
    expect(() =>
      buildSandboxProfile({ runRoot: '/tmp/a"b', nodePath: '/opt/node/bin/node', extraReadPaths: [] })
    ).toThrow()
  })

  it('rejects paths containing newlines', () => {
    expect(() =>
      buildSandboxProfile({ runRoot: '/tmp/a\nb', nodePath: '/opt/node/bin/node', extraReadPaths: [] })
    ).toThrow()
  })
})

describe('buildNodeArgs', () => {
  it('scopes fs permissions to the run root', () => {
    const args = buildNodeArgs({ runRoot: root, maxOldSpaceMb: 512 })
    expect(args).toContain('--permission')
    expect(args).toContain(`--allow-fs-read=${root}`)
    expect(args).toContain(`--allow-fs-write=${root}/output`)
    expect(args).toContain(`--allow-fs-write=${root}/evidence`)
    expect(args).toContain('--max-old-space-size=512')
    expect(args).toContain('--experimental-strip-types')
  })

  it('does not grant child-process or worker permissions', () => {
    const args = buildNodeArgs({ runRoot: root, maxOldSpaceMb: 512 })
    expect(args.join(' ')).not.toContain('--allow-child-process')
    expect(args.join(' ')).not.toContain('--allow-worker')
  })
})
