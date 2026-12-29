import { describe, expect, it } from 'vitest'
import { buildNodeArgs, buildSandboxProfile, deriveSandboxProfileVersion } from '../platform/darwin'

const root = '/tmp/run-root'
const nodePath = '/opt/node/bin/node'

describe('buildSandboxProfile', () => {
  it('denies by default and allows only the run root paths', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).toContain('(version 1)')
    expect(profile).toContain('(deny default)')
    expect(profile).toContain(`(allow process-exec (literal "${nodePath}"))`)
    expect(profile).toContain(`(subpath "${root}/input")`)
    expect(profile).toContain(`(subpath "${root}/output")`)
    expect(profile).toContain(`(subpath "${root}/evidence")`)
  })

  it('never allows network', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).not.toContain('network')
  })

  it('includes extra read paths for host libraries', () => {
    const profile = buildSandboxProfile({
      runRoot: root,
      nodePath,
      extraReadPaths: ['/app/node_modules/sharp']
    })
    expect(profile).toContain('(subpath "/app/node_modules/sharp")')
  })

  it('keeps output and evidence readable while writes stay scoped', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    const readStart = profile.indexOf('(allow file-read*')
    const writeStart = profile.indexOf('(allow file-write*')
    expect(readStart).toBeGreaterThanOrEqual(0)
    expect(writeStart).toBeGreaterThan(readStart)
    const readBlock = profile.slice(readStart, writeStart)
    const writeBlock = profile.slice(writeStart)
    expect(readBlock).toContain(`(subpath "${root}/output")`)
    expect(readBlock).toContain(`(subpath "${root}/evidence")`)
    expect(writeBlock).not.toContain(`(subpath "${root}/input")`)
    expect(writeBlock).not.toContain(`(subpath "${root}/script")`)
    expect(writeBlock).not.toContain(`(subpath "${root}/runtime")`)
  })

  it('grants the dyld root and the system read paths', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).toContain('(literal "/")')
    expect(profile).toContain('(subpath "/usr/lib")')
    expect(profile).toContain('(subpath "/System/Library/Frameworks")')
    expect(profile).toContain('(subpath "/System/Library/PrivateFrameworks")')
    expect(profile).toContain('(subpath "/System/Library/OpenSSL")')
  })

  it('targets only the node binary for process-exec', () => {
    const profile = buildSandboxProfile({
      runRoot: root,
      nodePath,
      extraReadPaths: ['/app/node_modules/sharp']
    })
    expect(profile.split('\n').filter((line) => line.includes('process-exec'))).toEqual([
      `(allow process-exec (literal "${nodePath}"))`
    ])
  })

  it('allows neither signals nor process-fork', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).not.toContain('(allow signal)')
    expect(profile).not.toContain('process-fork')
  })

  it('rejects paths containing quotes', () => {
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a"b', nodePath, extraReadPaths: [] })).toThrow()
  })

  it('rejects paths containing newlines', () => {
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a\nb', nodePath, extraReadPaths: [] })).toThrow()
  })
})

describe('buildSandboxProfile', function interpolatedPathValidation() {
  it('rejects control characters and backslashes in every interpolated path', () => {
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a\tb', nodePath, extraReadPaths: [] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a\rb', nodePath, extraReadPaths: [] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: '/tmp/run-root\\', nodePath, extraReadPaths: [] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: root, nodePath: '/opt/no"de', extraReadPaths: [] })).toThrow()
    expect(() =>
      buildSandboxProfile({ runRoot: root, nodePath: '/opt/node\\', extraReadPaths: [] })
    ).toThrow()
    expect(() => buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: ['/app/a"b'] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: ['/app/a\nb'] })).toThrow()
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

  it('emits one read root per extra runtime path', () => {
    const args = buildNodeArgs({
      runRoot: root,
      maxOldSpaceMb: 512,
      extraReadPaths: ['/app/Contents/Frameworks', '/app/Contents/Resources']
    })
    expect(args.filter((arg) => arg.startsWith('--allow-fs-read='))).toEqual([
      `--allow-fs-read=${root}`,
      '--allow-fs-read=/app/Contents/Frameworks',
      '--allow-fs-read=/app/Contents/Resources'
    ])
  })
})

describe('deriveSandboxProfileVersion', () => {
  it('derives a Node profile from the runtime major', () => {
    expect(deriveSandboxProfileVersion({ electronAsNode: false, nodeVersion: '22.23.2' })).toBe(
      'node22-typescript/1'
    )
  })

  it('distinguishes the Electron embedded Node runtime', () => {
    expect(deriveSandboxProfileVersion({ electronAsNode: true, nodeVersion: '24.21.0' })).toBe(
      'electron-node24-typescript/1'
    )
  })
})
