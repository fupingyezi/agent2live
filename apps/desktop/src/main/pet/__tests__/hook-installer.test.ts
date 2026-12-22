import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ExternalTaskSource,
  ExternalTaskSourceDto,
  PatchExternalTaskSourceInput
} from '@agent2live/contracts'
import {
  HookInstaller,
  buildHookCommand,
  parseOwnHookCommand,
  readTrustedHashes,
  shellQuote,
  type HookSourceSyncClient
} from '../hook-installer'

const tempDirs: string[] = []
const EXECUTABLE = '/Applications/My App/agent2live'
const REPORTER = '/Applications/My App/server/hook-reporter.cjs'

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function statusFor(input: PatchExternalTaskSourceInput): ExternalTaskSourceDto['status'] {
  return input.configState === 'installed' ? 'installed' : input.configState
}

interface Fixture {
  root: string
  dataDir: string
  claudeDir: string
  codexDir: string
  installer: HookInstaller
  calls: Array<{ source: ExternalTaskSource; input: PatchExternalTaskSourceInput }>
  sync: HookSourceSyncClient
}

function fixture(overrides: Partial<{ supported: boolean; reporterPath: string | null }> = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'hook-installer-test-'))
  tempDirs.push(root)
  const dataDir = join(root, 'data')
  const claudeDir = join(root, 'claude')
  const codexDir = join(root, 'codex')
  const calls: Array<{ source: ExternalTaskSource; input: PatchExternalTaskSourceInput }> = []
  const sync: HookSourceSyncClient = {
    async patchSource(source, input): Promise<ExternalTaskSourceDto> {
      calls.push({ source, input })
      const status = statusFor(input)
      return {
        source,
        enabled: input.enabled,
        installationId: input.installationId,
        configState: input.configState,
        reasonCode: input.reasonCode,
        status,
        available: status === 'active',
        lastSyncAt: status === 'active' ? 100 : null,
        rowVersion: 1,
        updatedAt: 1
      }
    }
  }
  const installer = new HookInstaller({
    dataDir,
    supported: overrides.supported ?? true,
    executablePath: EXECUTABLE,
    reporterPath: overrides.reporterPath === undefined ? REPORTER : overrides.reporterPath,
    claudeConfigDir: claudeDir,
    codexHome: codexDir,
    now: () => 1_700_000_000_000
  })
  return { root, dataDir, claudeDir, codexDir, installer, calls, sync }
}

function claudeSettings(f: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(join(f.claudeDir, 'settings.json'), 'utf8')) as Record<string, unknown>
}

function codexHooks(f: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(join(f.codexDir, 'hooks.json'), 'utf8')) as Record<string, unknown>
}

function ownHandlersInEvent(config: Record<string, unknown>, event: string): unknown[] {
  const hooks = config.hooks as Record<string, unknown[]> | undefined
  const groups = hooks?.[event] ?? []
  return groups
    .flatMap((group) => ((group as { hooks?: unknown[] }).hooks ?? []) as unknown[])
    .filter(
      (handler) =>
        typeof (handler as { command?: unknown }).command === 'string' &&
        parseOwnHookCommand((handler as { command: string }).command) !== null
    )
}

function expectedCommand(f: Fixture, source: ExternalTaskSource, installationId: string): string {
  return buildHookCommand({
    executablePath: EXECUTABLE,
    reporterPath: REPORTER,
    source,
    installationId,
    descriptorPath: join(f.dataDir, 'runtime', 'hook-reporter.json')
  })
}

function expectClaudeHooksInstalled(f: Fixture, installationId: string): void {
  const hooks = claudeSettings(f).hooks as Record<string, unknown[]>
  const command = expectedCommand(f, 'claude', installationId)
  for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
    expect(ownHandlersInEvent(claudeSettings(f), event)).toEqual([{ type: 'command', command, timeout: 5 }])
  }
  expect(hooks['SessionEnd']).toContainEqual({
    hooks: [{ type: 'command', command, timeout: 2 }]
  })
  expect(hooks['Notification']).toContainEqual({
    matcher: 'permission_prompt',
    hooks: [{ type: 'command', command, timeout: 5 }]
  })
}

function writeCodexTrust(f: Fixture, token = 'sha256:trusted'): void {
  mkdirSync(f.codexDir, { recursive: true })
  const hooksPath = realpathSync(join(f.codexDir, 'hooks.json'))
  const events = ['user_prompt_submit', 'pre_tool_use', 'post_tool_use', 'stop', 'session_end']
  const sections = events.map(
    (event) => `[hooks.state."${hooksPath}:${event}:0:0"]\ntrusted_hash = "${token}-${event}"`
  )
  writeFileSync(join(f.codexDir, 'config.toml'), `${sections.join('\n\n')}\n`)
}

describe('hook command construction', () => {
  it('quotes paths with spaces, quotes, dollars, backticks and non-ASCII characters', () => {
    const command = buildHookCommand({
      executablePath: "/Applications/My App's/agent2live",
      reporterPath: '/Applications/A$B`C/hook-reporter.cjs',
      source: 'claude',
      installationId: 'ins_test-1',
      descriptorPath: '/Users/dev/Library/Application Support/agent2live/runtime/hook-reporter.json'
    })
    expect(command).toContain(shellQuote("/Applications/My App's/agent2live"))
    expect(command.startsWith('ELECTRON_RUN_AS_NODE=1 ')).toBe(true)
    expect(parseOwnHookCommand(command)).toEqual({ source: 'claude', installationId: 'ins_test-1' })
  })

  it('does not recognize foreign commands that merely mention the reporter file', () => {
    expect(parseOwnHookCommand('node /tmp/hook-reporter.cjs --source claude')).toBeNull()
    expect(
      parseOwnHookCommand(
        "ELECTRON_RUN_AS_NODE=1 'exe' 'hook-reporter.cjs' --source 'claude' --installation-id 'ins_1' --descriptor 'relative.json'"
      )
    ).toBeNull()
    expect(
      parseOwnHookCommand(
        "ELECTRON_RUN_AS_NODE=1 'exe' 'hook-reporter.cjs' --source 'claude' --installation-id 'ins_1' --descriptor '/tmp/a' && echo hi"
      )
    ).toBeNull()
    expect(
      parseOwnHookCommand(
        "ELECTRON_RUN_AS_NODE=1 'exe' 'hook-reporter.cjs' --source 'other' --installation-id 'ins_1' --descriptor '/tmp/a'"
      )
    ).toBeNull()
  })
})

describe('Claude hook installation', () => {
  it('merges hooks while preserving user settings and other handlers', async () => {
    const f = fixture()
    mkdirSync(f.claudeDir, { recursive: true })
    const settingsPath = join(f.claudeDir, 'settings.json')
    writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: 'dark',
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me' }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }],
          UnknownEvent: [{ hooks: [{ type: 'command', command: 'keep unknown' }] }]
        }
      }),
      { mode: 0o640 }
    )
    chmodSync(settingsPath, 0o640)
    const result = await f.installer.install('claude', f.sync)
    expect(result).toMatchObject({
      source: 'claude',
      status: 'installed',
      reasonCode: 'AWAITING_SIGNAL'
    })
    expect(f.calls[0]?.input).toMatchObject({
      enabled: true,
      configState: 'installed',
      reasonCode: null
    })
    const installationId = f.calls[0]!.input.installationId!
    expect(installationId).toMatch(/^ins_[0-9a-f]{32}$/)
    expect(statSync(settingsPath).mode & 0o777).toBe(0o640)
    const config = claudeSettings(f)
    expect(config.theme).toBe('dark')
    const hooks = config.hooks as Record<string, unknown[]>
    expect(hooks.UnknownEvent).toEqual([{ hooks: [{ type: 'command', command: 'keep unknown' }] }])
    expect(hooks.PreToolUse![0]).toEqual({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'echo keep-me' }]
    })
    expect(hooks.Stop![0]).toEqual({ hooks: [{ type: 'command', command: 'notify-send done' }] })
    expectClaudeHooksInstalled(f, installationId)
  })

  it('creates private settings and stays idempotent on repeat install', async () => {
    const f = fixture()
    await f.installer.install('claude', f.sync)
    expect(statSync(join(f.claudeDir, 'settings.json')).mode & 0o777).toBe(0o600)
    const again = await f.installer.install('claude', f.sync)
    expect(again.status).toBe('installed')
    expect(f.calls[1]?.input.installationId).toBe(f.calls[0]?.input.installationId)
    const config = claudeSettings(f)
    for (const event of [
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'Stop',
      'SessionEnd',
      'Notification'
    ]) {
      expect(ownHandlersInEvent(config, event)).toHaveLength(1)
    }
    expectClaudeHooksInstalled(f, f.calls[0]!.input.installationId!)
  })
})

describe('Claude hook config validation', () => {
  it('keeps invalid configs untouched and reads trust hashes', async () => {
    const f = fixture()
    mkdirSync(f.claudeDir, { recursive: true })
    const path = join(f.claudeDir, 'settings.json')
    writeFileSync(path, '{broken')
    expect(await f.installer.install('claude', f.sync)).toEqual({
      source: 'claude',
      status: 'error',
      reasonCode: 'CONFIG_INVALID'
    })
    expect(readFileSync(path, 'utf8')).toBe('{broken')
    expect(f.calls).toHaveLength(0)
    writeFileSync(path, JSON.stringify({ hooks: [] }))
    expect(await f.installer.install('claude', f.sync)).toMatchObject({
      status: 'error',
      reasonCode: 'CONFIG_INVALID'
    })
    expect(
      readTrustedHashes('[hooks.state."/tmp/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:abc"\n').get(
        '/tmp/hooks.json:stop:0:0'
      )
    ).toBe('sha256:abc')
  })
})

describe('Claude hook recovery and edge states', () => {
  it('repairs partial installs with a fresh installation id', async () => {
    const f = fixture()
    await f.installer.install('claude', f.sync)
    const firstId = f.calls[0]!.input.installationId!
    const path = join(f.claudeDir, 'settings.json')
    const damaged = claudeSettings(f)
    delete (damaged.hooks as Record<string, unknown[]>)['PostToolUse']
    writeFileSync(path, JSON.stringify(damaged, null, 2))
    expect(await f.installer.calibrate('claude', f.sync)).toEqual({
      source: 'claude',
      status: 'error',
      reasonCode: 'PARTIAL_INSTALL'
    })
    expect((await f.installer.install('claude', f.sync)).status).toBe('installed')
    expect(f.calls.at(-1)!.input.installationId).not.toBe(firstId)
    expect(ownHandlersInEvent(claudeSettings(f), 'PostToolUse')).toHaveLength(1)
  })

  it('reports missing reporter binaries and unsupported platforms', async () => {
    const missing = fixture({ reporterPath: null })
    expect(await missing.installer.install('claude', missing.sync)).toEqual({
      source: 'claude',
      status: 'error',
      reasonCode: 'REPORTER_MISSING'
    })
    expect(existsSync(join(missing.claudeDir, 'settings.json'))).toBe(false)
    const unsupported = fixture({ supported: false })
    expect((await unsupported.installer.status(unsupported.sync)).sources).toEqual([
      { source: 'claude', status: 'unsupported', reasonCode: 'PLATFORM_UNSUPPORTED' },
      { source: 'codex', status: 'unsupported', reasonCode: 'PLATFORM_UNSUPPORTED' }
    ])
    expect(existsSync(join(unsupported.claudeDir, 'settings.json'))).toBe(false)
    expect(unsupported.calls.every((call) => call.input.configState === 'unsupported')).toBe(true)
  })

  it('reports sync failures without rolling back local config', async () => {
    const f = fixture()
    const failing: HookSourceSyncClient = {
      patchSource: async () => {
        throw new Error('offline')
      }
    }
    expect(await f.installer.install('claude', failing)).toEqual({
      source: 'claude',
      status: 'error',
      reasonCode: 'SOURCE_SYNC_FAILED'
    })
    expect(ownHandlersInEvent(claudeSettings(f), 'Stop')).toHaveLength(1)
    expect((await f.installer.calibrate('claude', f.sync)).status).toBe('installed')
  })
})

describe('Claude hook uninstall', () => {
  it('removes only own handlers and preserves unrelated hook fields', async () => {
    const f = fixture()
    mkdirSync(f.claudeDir, { recursive: true })
    writeFileSync(
      join(f.claudeDir, 'settings.json'),
      JSON.stringify({
        theme: 'light',
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'other', timeout: 30, custom: true }] }]
        }
      })
    )
    await f.installer.install('claude', f.sync)
    expect(await f.installer.uninstall('claude', f.sync)).toEqual({
      source: 'claude',
      status: 'not_installed',
      reasonCode: null
    })
    expect(f.calls.at(-1)?.input).toEqual({
      enabled: false,
      installationId: null,
      configState: 'not_installed',
      reasonCode: null
    })
    expect(claudeSettings(f)).toEqual({
      theme: 'light',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other', timeout: 30, custom: true }] }] }
    })
    expect(existsSync(join(f.dataDir, 'runtime', 'hook-installations.json'))).toBe(false)
  })

  it('records pending revoke while offline and flushes it on reconnect', async () => {
    const f = fixture()
    await f.installer.install('claude', f.sync)
    expect(await f.installer.uninstall('claude', null)).toEqual({
      source: 'claude',
      status: 'not_installed',
      reasonCode: 'REVOKE_PENDING'
    })
    expect(ownHandlersInEvent(claudeSettings(f), 'Stop')).toHaveLength(0)
    expect((await f.installer.status(f.sync)).sources).toEqual([
      { source: 'claude', status: 'not_installed', reasonCode: null },
      { source: 'codex', status: 'not_installed', reasonCode: null }
    ])
    expect(f.calls.at(-1)?.input).toEqual({
      enabled: false,
      installationId: null,
      configState: 'not_installed',
      reasonCode: null
    })
    expect(existsSync(join(f.dataDir, 'runtime', 'hook-installations.json'))).toBe(false)
  })

  it('keeps a repair signal when config cleanup fails after revoking', async () => {
    const f = fixture()
    await f.installer.install('claude', f.sync)
    const path = join(f.claudeDir, 'settings.json')
    writeFileSync(path, '{corrupted')
    expect(await f.installer.uninstall('claude', f.sync)).toEqual({
      source: 'claude',
      status: 'error',
      reasonCode: 'CONFIG_INVALID'
    })
    expect(existsSync(join(f.dataDir, 'runtime', 'hook-installations.json'))).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('{corrupted')
  })
})

describe('Codex hook trust flow', () => {
  it('requires user trust after install and becomes installed once trusted', async () => {
    const f = fixture()
    mkdirSync(f.codexDir, { recursive: true })
    writeFileSync(
      join(f.codexDir, 'hooks.json'),
      JSON.stringify({
        description: 'existing',
        hooks: { PreCompact: [{ hooks: [{ type: 'command', command: 'echo other' }] }] }
      })
    )
    expect(await f.installer.install('codex', f.sync)).toEqual({
      source: 'codex',
      status: 'pending_trust',
      reasonCode: 'HOOK_TRUST_REQUIRED'
    })
    expect(f.calls[0]?.input).toMatchObject({
      enabled: true,
      configState: 'pending_trust',
      reasonCode: 'HOOK_TRUST_REQUIRED'
    })
    const hooks = codexHooks(f)
    expect(hooks.description).toBe('existing')
    expect((hooks.hooks as Record<string, unknown[]>)['PreCompact']).toEqual([
      { hooks: [{ type: 'command', command: 'echo other' }] }
    ])
    writeCodexTrust(f)
    expect(await f.installer.calibrate('codex', f.sync)).toEqual({
      source: 'codex',
      status: 'installed',
      reasonCode: 'AWAITING_SIGNAL'
    })
    const raw = readFileSync(join(f.codexDir, 'hooks.json'), 'utf8')
    writeFileSync(join(f.codexDir, 'hooks.json'), `${raw}\n`)
    expect(await f.installer.calibrate('codex', f.sync)).toMatchObject({
      status: 'pending_trust',
      reasonCode: 'HOOK_TRUST_REQUIRED'
    })
  })

  it('waits for a new trust hash after repair and leaves config.toml untouched', async () => {
    const f = fixture()
    expect((await f.installer.install('codex', f.sync)).status).toBe('pending_trust')
    writeCodexTrust(f)
    expect((await f.installer.calibrate('codex', f.sync)).status).toBe('installed')
    const hooks = codexHooks(f)
    delete (hooks.hooks as Record<string, unknown[]>)['PreToolUse']
    writeFileSync(join(f.codexDir, 'hooks.json'), JSON.stringify(hooks, null, 2))
    expect(await f.installer.install('codex', f.sync)).toMatchObject({
      status: 'pending_trust',
      reasonCode: 'HOOK_TRUST_REQUIRED'
    })
    writeCodexTrust(f, 'sha256:new')
    expect((await f.installer.calibrate('codex', f.sync)).status).toBe('installed')
    const before = readFileSync(join(f.codexDir, 'config.toml'), 'utf8')
    expect(await f.installer.uninstall('codex', f.sync)).toEqual({
      source: 'codex',
      status: 'not_installed',
      reasonCode: null
    })
    expect(readFileSync(join(f.codexDir, 'config.toml'), 'utf8')).toBe(before)
    expect(codexHooks(f).hooks).toBeUndefined()
  })
})
