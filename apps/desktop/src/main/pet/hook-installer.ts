import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { HOOK_RUNTIME_DESCRIPTOR_FILENAME } from '@agent2live/contracts'
import type {
  ExternalTaskSource,
  ExternalTaskSourceDto,
  ExternalTaskSourceStatus,
  PatchExternalTaskSourceInput
} from '@agent2live/contracts'
import type { PetHookSourceStatus, PetHookStatusResult } from '@desktop/shared'

type HookConfigState = 'unsupported' | 'not_installed' | 'pending_trust' | 'installed' | 'error'

interface HookEventSpec {
  event: string
  snake: string
  matcher: string | null
  timeout: number
}

interface HookRecord {
  installationId: string
  installedAt: number
  hooksDigest: string | null
  pendingRevoke: boolean
  staleTrustHashes: Record<string, string> | null
}

interface HookRecordFile {
  schemaVersion: 'hook-installations/1'
  sources: Partial<Record<ExternalTaskSource, HookRecord>>
}

interface ExpectedHook {
  installationId: string
  command: string
}

interface LocalInspection {
  state: HookConfigState
  reasonCode: string | null
  installationId: string | null
}

interface HookAnalysis {
  complete: boolean
  anyOwn: boolean
  stale: boolean
}

export interface HookSourceSyncClient {
  patchSource(source: ExternalTaskSource, input: PatchExternalTaskSourceInput): Promise<ExternalTaskSourceDto>
}

export interface HookInstallerOptions {
  dataDir: string
  supported: boolean
  executablePath: string
  reporterPath: string | null
  claudeConfigDir: string
  codexHome: string
  now?: () => number
}

export class ConfigInvalidError extends Error {
  constructor(message = 'CONFIG_INVALID') {
    super(message)
    this.name = 'ConfigInvalidError'
  }
}

class ConfigConflictError extends Error {
  constructor() {
    super('CONFIG_CONFLICT')
    this.name = 'ConfigConflictError'
  }
}

const HOOK_EVENTS: Record<ExternalTaskSource, HookEventSpec[]> = {
  claude: [
    { event: 'UserPromptSubmit', snake: 'user_prompt_submit', matcher: null, timeout: 5 },
    { event: 'PreToolUse', snake: 'pre_tool_use', matcher: null, timeout: 5 },
    { event: 'PostToolUse', snake: 'post_tool_use', matcher: null, timeout: 5 },
    { event: 'Stop', snake: 'stop', matcher: null, timeout: 5 },
    { event: 'SessionEnd', snake: 'session_end', matcher: null, timeout: 2 },
    {
      event: 'Notification',
      snake: 'notification',
      matcher: 'permission_prompt',
      timeout: 5
    }
  ],
  codex: [
    { event: 'UserPromptSubmit', snake: 'user_prompt_submit', matcher: null, timeout: 5 },
    { event: 'PreToolUse', snake: 'pre_tool_use', matcher: null, timeout: 5 },
    { event: 'PostToolUse', snake: 'post_tool_use', matcher: null, timeout: 5 },
    { event: 'Stop', snake: 'stop', matcher: null, timeout: 5 },
    { event: 'SessionEnd', snake: 'session_end', matcher: null, timeout: 2 }
  ]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 单引号包裹参数，供 POSIX shell 解析；内部单引号用关闭-转义-重开拼接。 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** 生成的 Hook 命令只使用环境变量前缀与单引号参数，避免 shell 展开路径与标记。 */
export function buildHookCommand(input: {
  executablePath: string
  reporterPath: string
  source: ExternalTaskSource
  installationId: string
  descriptorPath: string
}): string {
  return [
    'ELECTRON_RUN_AS_NODE=1',
    shellQuote(input.executablePath),
    shellQuote(input.reporterPath),
    '--source',
    shellQuote(input.source),
    '--installation-id',
    shellQuote(input.installationId),
    '--descriptor',
    shellQuote(input.descriptorPath)
  ].join(' ')
}

const FORBIDDEN_UNQUOTED = new Set([
  '"',
  '`',
  '$',
  ';',
  '|',
  '&',
  '<',
  '>',
  '(',
  ')',
  '{',
  '}',
  '*',
  '?',
  '[',
  ']',
  '~',
  '\n'
])

function readSingleQuoted(command: string, start: number): { text: string; next: number } | null {
  let index = start + 1
  let text = ''
  while (index < command.length) {
    const char = command[index]!
    if (char === "'") return { text, next: index + 1 }
    text += char
    index += 1
  }
  return null
}

function readQuotedOrEscaped(
  command: string,
  index: number,
  char: string
): { text: string; next: number } | null {
  if (char === "'") return readSingleQuoted(command, index)
  if (index + 1 >= command.length) return null
  return { text: command[index + 1]!, next: index + 2 }
}

function readCommandToken(command: string, start: number): { text: string; next: number } | null {
  let index = start
  let text = ''
  while (index < command.length) {
    const char = command[index]!
    if (char === ' ' || char === '\t') break
    if (char === "'" || char === '\\') {
      const segment = readQuotedOrEscaped(command, index, char)
      if (segment === null) return null
      text += segment.text
      index = segment.next
      continue
    }
    if (FORBIDDEN_UNQUOTED.has(char)) return null
    text += char
    index += 1
  }
  return { text, next: index }
}

function tokenizeOwnCommand(command: string): string[] | null {
  const tokens: string[] = []
  let index = 0
  while (index < command.length) {
    if (command[index] === ' ' || command[index] === '\t') {
      index += 1
      continue
    }
    const token = readCommandToken(command, index)
    if (token === null) return null
    tokens.push(token.text)
    index = token.next
  }
  return tokens
}

/** 仅通过参数结构识别自有 handler，无法解析或结构不符的命令一律保留。 */
export function parseOwnHookCommand(
  command: string
): { source: ExternalTaskSource; installationId: string } | null {
  const tokens = tokenizeOwnCommand(command)
  if (tokens === null || tokens.length !== 9) return null
  if (tokens[0] !== 'ELECTRON_RUN_AS_NODE=1') return null
  if (basename(tokens[2]!) !== 'hook-reporter.cjs') return null
  if (tokens[3] !== '--source') return null
  const source = tokens[4]
  if (source !== 'claude' && source !== 'codex') return null
  if (tokens[5] !== '--installation-id' || !/^[A-Za-z0-9._:-]{1,128}$/.test(tokens[6]!)) return null
  if (tokens[7] !== '--descriptor' || !isAbsolute(tokens[8]!)) return null
  return { source, installationId: tokens[6]! }
}

function normalizeMatcher(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new ConfigInvalidError()
  return value
}

function isOwnHandler(handler: unknown, source: ExternalTaskSource): boolean {
  if (!isPlainObject(handler) || typeof handler.command !== 'string') return false
  const own = parseOwnHookCommand(handler.command)
  return own !== null && own.source === source
}

function handlerMatchesExpected(
  handler: unknown,
  spec: HookEventSpec,
  source: ExternalTaskSource,
  expected: ExpectedHook
): boolean {
  if (!isPlainObject(handler)) return false
  if (handler.type !== 'command' || handler.timeout !== spec.timeout) return false
  if (typeof handler.command !== 'string' || handler.command !== expected.command) return false
  const own = parseOwnHookCommand(handler.command)
  return own !== null && own.source === source && own.installationId === expected.installationId
}

function matcherMatches(value: unknown, spec: HookEventSpec): boolean {
  return normalizeMatcher(value) === spec.matcher
}

function desiredGroup(spec: HookEventSpec, command: string): Record<string, unknown> {
  return {
    ...(spec.matcher === null ? {} : { matcher: spec.matcher }),
    hooks: [{ type: 'command', command, timeout: spec.timeout }]
  }
}

function readGroups(value: unknown): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new ConfigInvalidError()
  return value
}

function groupHandlers(group: Record<string, unknown>): unknown[] {
  const value = group.hooks
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new ConfigInvalidError()
  return value as unknown[]
}

function splitOwnHandlers(
  handlers: unknown[],
  source: ExternalTaskSource
): { kept: unknown[]; ownCount: number } {
  const kept: unknown[] = []
  let ownCount = 0
  for (const handler of handlers) {
    if (isOwnHandler(handler, source)) ownCount += 1
    else kept.push(handler)
  }
  return { kept, ownCount }
}

function isExactOwnGroup(
  group: Record<string, unknown>,
  handlers: unknown[],
  spec: HookEventSpec,
  source: ExternalTaskSource,
  expected: ExpectedHook
): boolean {
  if (handlers.length !== 1 || !matcherMatches(group.matcher, spec)) return false
  return handlerMatchesExpected(handlers[0], spec, source, expected)
}

function mergeEventGroups(
  groups: unknown[],
  spec: HookEventSpec,
  source: ExternalTaskSource,
  expected: ExpectedHook
): { changed: boolean; groups: unknown[] } {
  const next: unknown[] = []
  let exactKept = false
  for (const group of groups) {
    if (!isPlainObject(group)) throw new ConfigInvalidError()
    const handlers = groupHandlers(group)
    const { kept, ownCount } = splitOwnHandlers(handlers, source)
    if (ownCount === 0) {
      next.push(group)
      continue
    }
    if (!exactKept && isExactOwnGroup(group, handlers, spec, source, expected)) {
      exactKept = true
      next.push(group)
      continue
    }
    if (kept.length > 0) next.push({ ...group, hooks: kept })
  }
  if (!exactKept) next.push(desiredGroup(spec, expected.command))
  return { changed: JSON.stringify(next) !== JSON.stringify(groups), groups: next }
}

/** 合并或规范化事件数组里属于当前来源的 handler，保留其他 hook、matcher 与未知字段。 */
export function mergeHookConfig(
  root: Record<string, unknown>,
  source: ExternalTaskSource,
  expected: ExpectedHook
): boolean {
  const hooksValue = root.hooks
  if (hooksValue !== undefined && !isPlainObject(hooksValue)) throw new ConfigInvalidError()
  const hooksMap: Record<string, unknown> = hooksValue === undefined ? {} : { ...hooksValue }
  let changed = false
  for (const spec of HOOK_EVENTS[source]) {
    const groups = readGroups(hooksMap[spec.event])
    const merged = mergeEventGroups(groups, spec, source, expected)
    if (merged.changed) {
      hooksMap[spec.event] = merged.groups
      changed = true
    }
  }
  if (changed) root.hooks = hooksMap
  return changed
}

function filterEventGroups(
  groups: unknown[],
  source: ExternalTaskSource
): { groups: unknown[]; removed: boolean } {
  const next: unknown[] = []
  let removed = false
  for (const group of groups) {
    if (!isPlainObject(group)) throw new ConfigInvalidError()
    const handlers = groupHandlers(group)
    const kept = handlers.filter((handler) => !isOwnHandler(handler, source))
    if (kept.length === handlers.length) {
      next.push(group)
      continue
    }
    removed = true
    if (kept.length > 0) next.push({ ...group, hooks: kept })
  }
  return { groups: next, removed }
}

/** 移除当前来源的自有 handler；无法确认归属或结构异常时抛出并不改写文件。 */
export function removeOwnHooks(root: Record<string, unknown>, source: ExternalTaskSource): boolean {
  const hooksValue = root.hooks
  if (hooksValue === undefined) return false
  if (!isPlainObject(hooksValue)) throw new ConfigInvalidError()
  const hooksMap: Record<string, unknown> = {}
  let changed = false
  for (const [eventName, value] of Object.entries(hooksValue)) {
    const groups = value === undefined ? [] : readGroups(value)
    const filtered = filterEventGroups(groups, source)
    if (filtered.removed) changed = true
    if (filtered.groups.length > 0) hooksMap[eventName] = filtered.groups
  }
  if (!changed) return false
  if (Object.keys(hooksMap).length === 0) delete root.hooks
  else root.hooks = hooksMap
  return true
}

function inspectEvent(
  value: unknown,
  spec: HookEventSpec,
  source: ExternalTaskSource,
  expected: ExpectedHook | null
): { own: number; exact: number; stale: boolean } {
  if (value === undefined) return { own: 0, exact: 0, stale: false }
  if (!Array.isArray(value)) throw new ConfigInvalidError()
  let own = 0
  let exact = 0
  let stale = false
  for (const group of value) {
    if (!isPlainObject(group)) throw new ConfigInvalidError()
    const handlerValue = group.hooks
    if (handlerValue !== undefined && !Array.isArray(handlerValue)) throw new ConfigInvalidError()
    const handlers = handlerValue === undefined ? [] : (handlerValue as unknown[])
    const ownHandlers = handlers.filter((handler) => isOwnHandler(handler, source))
    if (ownHandlers.length === 0) continue
    own += ownHandlers.length
    const exactHandler =
      handlers.length === 1 &&
      expected !== null &&
      matcherMatches(group.matcher, spec) &&
      handlerMatchesExpected(handlers[0], spec, source, expected)
    if (exactHandler) exact += 1
    else stale = true
  }
  return { own, exact, stale }
}

function analyzeHooks(
  root: Record<string, unknown>,
  source: ExternalTaskSource,
  expected: ExpectedHook | null
): HookAnalysis {
  const hooksValue = root.hooks
  if (hooksValue !== undefined && !isPlainObject(hooksValue)) throw new ConfigInvalidError()
  const hooksMap = hooksValue === undefined ? {} : hooksValue
  let complete = true
  let anyOwn = false
  let stale = false
  for (const spec of HOOK_EVENTS[source]) {
    const result = inspectEvent(hooksMap[spec.event], spec, source, expected)
    if (result.own > 0) anyOwn = true
    if (result.stale) stale = true
    if (result.exact !== 1 || result.own !== 1) complete = false
  }
  return { complete, anyOwn, stale }
}

/** 解析 Codex config.toml 中 [hooks.state."..."] 段的 trusted_hash。 */
export function readTrustedHashes(toml: string): Map<string, string> {
  const hashes = new Map<string, string>()
  let currentKey: string | null = null
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('[')) {
      const section = /^\[hooks\.state\."(.+)"\]$/.exec(line)
      currentKey = section === null ? null : section[1]!
      continue
    }
    if (currentKey === null) continue
    const matched = /^trusted_hash\s*=\s*"([^"]+)"$/.exec(line)
    if (matched !== null) {
      hashes.set(currentKey, matched[1]!)
      currentKey = null
    }
  }
  return hashes
}

function findOwnHandlerKey(
  groups: unknown,
  spec: HookEventSpec,
  hooksPath: string,
  source: ExternalTaskSource,
  expected: ExpectedHook
): string | null {
  if (!Array.isArray(groups)) return null
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]
    if (!isPlainObject(group) || !matcherMatches(group.matcher, spec)) continue
    const handlers = group.hooks
    if (!Array.isArray(handlers)) continue
    const handlerIndex = handlers.findIndex((handler) =>
      handlerMatchesExpected(handler, spec, source, expected)
    )
    if (handlerIndex !== -1) return `${hooksPath}:${spec.snake}:${groupIndex}:${handlerIndex}`
  }
  return null
}

function trustedStateKeys(
  root: Record<string, unknown>,
  source: ExternalTaskSource,
  hooksPath: string,
  expected: ExpectedHook
): Map<string, string> | null {
  const hooksValue = root.hooks
  if (!isPlainObject(hooksValue)) return null
  const keys = new Map<string, string>()
  for (const spec of HOOK_EVENTS[source]) {
    const key = findOwnHandlerKey(hooksValue[spec.event], spec, hooksPath, source, expected)
    if (key === null) return null
    keys.set(spec.event, key)
  }
  return keys
}

export class HookInstaller {
  private readonly dataDir: string
  private readonly supported: boolean
  private readonly executablePath: string
  private readonly reporterPath: string | null
  private readonly claudeSettingsPath: string
  private readonly codexHooksPath: string
  private readonly codexConfigPath: string
  private readonly now: () => number
  private readonly descriptorPath: string
  private readonly recordPath: string
  private tmpCounter = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: HookInstallerOptions) {
    this.dataDir = options.dataDir
    this.supported = options.supported
    this.executablePath = options.executablePath
    this.reporterPath = options.reporterPath
    this.claudeSettingsPath = join(options.claudeConfigDir, 'settings.json')
    this.codexHooksPath = join(options.codexHome, 'hooks.json')
    this.codexConfigPath = join(options.codexHome, 'config.toml')
    this.descriptorPath = join(this.dataDir, 'runtime', HOOK_RUNTIME_DESCRIPTOR_FILENAME)
    this.recordPath = join(this.dataDir, 'runtime', 'hook-installations.json')
    this.now = options.now ?? (() => Date.now())
  }

  install(source: ExternalTaskSource, sync: HookSourceSyncClient | null): Promise<PetHookSourceStatus> {
    return this.exclusive(() => this.installUnlocked(source, sync))
  }

  uninstall(source: ExternalTaskSource, sync: HookSourceSyncClient | null): Promise<PetHookSourceStatus> {
    return this.exclusive(() => this.uninstallUnlocked(source, sync))
  }

  calibrate(source: ExternalTaskSource, sync: HookSourceSyncClient | null): Promise<PetHookSourceStatus> {
    return this.exclusive(() => this.reconcileUnlocked(source, sync))
  }

  status(sync: HookSourceSyncClient | null): Promise<PetHookStatusResult> {
    return this.exclusive(async () => {
      const claude = await this.reconcileUnlocked('claude', sync)
      const codex = await this.reconcileUnlocked('codex', sync)
      return { sources: [claude, codex] }
    })
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private configPath(source: ExternalTaskSource): string {
    return source === 'claude' ? this.claudeSettingsPath : this.codexHooksPath
  }

  private command(source: ExternalTaskSource, installationId: string): string {
    if (this.reporterPath === null) throw new ConfigInvalidError('REPORTER_MISSING')
    return buildHookCommand({
      executablePath: this.executablePath,
      reporterPath: this.reporterPath,
      source,
      installationId,
      descriptorPath: this.descriptorPath
    })
  }

  private async installUnlocked(
    source: ExternalTaskSource,
    sync: HookSourceSyncClient | null
  ): Promise<PetHookSourceStatus> {
    if (!this.supported) return this.reconcileUnlocked(source, sync)
    if (this.reporterPath === null) return { source, status: 'error', reasonCode: 'REPORTER_MISSING' }
    const recordFile = this.readRecordFile()
    let record = recordFile.sources[source]
    if (record?.pendingRevoke === true) {
      const status = await this.finishRevoke(source, recordFile, sync)
      if (status !== null) return status
      record = undefined
    }
    const installationId =
      this.reusableInstallationId(source, record) ?? `ins_${randomUUID().replaceAll('-', '')}`
    const expected = { installationId, command: this.command(source, installationId) }
    const written = this.writeInstallationConfig(source, expected, record)
    if (!written.ok) return { source, status: 'error', reasonCode: written.reasonCode }
    recordFile.sources[source] = {
      installationId,
      installedAt: record?.installedAt ?? this.now(),
      hooksDigest: written.hooksDigest,
      pendingRevoke: false,
      staleTrustHashes: written.staleTrustHashes
    }
    this.writeRecordFile(recordFile)
    return this.reconcileUnlocked(source, sync)
  }

  private reusableInstallationId(
    source: ExternalTaskSource,
    record: HookRecord | undefined
  ): string | undefined {
    if (record === undefined) return undefined
    const expected = {
      installationId: record.installationId,
      command: this.command(source, record.installationId)
    }
    try {
      const root = parseConfig(readFileSync(this.configPath(source), 'utf8'))
      return analyzeHooks(root, source, expected).complete ? record.installationId : undefined
    } catch {
      return undefined
    }
  }

  private writeInstallationConfig(
    source: ExternalTaskSource,
    expected: ExpectedHook,
    record: HookRecord | undefined
  ):
    | { ok: true; hooksDigest: string | null; staleTrustHashes: Record<string, string> | null }
    | { ok: false; reasonCode: string } {
    let changed: boolean
    try {
      changed = this.mutateConfig(source, (root) => mergeHookConfig(root, source, expected))
    } catch (error) {
      return {
        ok: false,
        reasonCode: error instanceof ConfigInvalidError ? 'CONFIG_INVALID' : 'CONFIG_CONFLICT'
      }
    }
    if (source !== 'codex') {
      return { ok: true, hooksDigest: null, staleTrustHashes: record?.staleTrustHashes ?? null }
    }
    const raw = readFileSync(this.codexHooksPath, 'utf8')
    const staleTrustHashes = changed
      ? this.captureTrustHashes(parseConfig(raw), expected)
      : (record?.staleTrustHashes ?? null)
    return { ok: true, hooksDigest: sha256Hex(raw), staleTrustHashes }
  }

  private async finishRevoke(
    source: ExternalTaskSource,
    recordFile: HookRecordFile,
    sync: HookSourceSyncClient | null
  ): Promise<PetHookSourceStatus | null> {
    try {
      this.removeConfig(source)
    } catch (error) {
      return {
        source,
        status: 'error',
        reasonCode: error instanceof ConfigInvalidError ? 'CONFIG_INVALID' : 'CONFIG_CLEANUP_FAILED'
      }
    }
    const synced = await this.trySync(source, sync, {
      enabled: false,
      installationId: null,
      configState: 'not_installed',
      reasonCode: null
    })
    if (!synced.ok) return { source, status: 'not_installed', reasonCode: 'REVOKE_PENDING' }
    delete recordFile.sources[source]
    this.writeRecordFile(recordFile)
    return null
  }

  private async uninstallUnlocked(
    source: ExternalTaskSource,
    sync: HookSourceSyncClient | null
  ): Promise<PetHookSourceStatus> {
    const recordFile = this.readRecordFile()
    const record = recordFile.sources[source]
    const synced = await this.trySync(source, sync, {
      enabled: false,
      installationId: null,
      configState: 'not_installed',
      reasonCode: null
    })
    try {
      this.removeConfig(source)
    } catch (error) {
      if (record !== undefined) {
        recordFile.sources[source] = { ...record, pendingRevoke: true }
        this.writeRecordFile(recordFile)
      }
      return {
        source,
        status: 'error',
        reasonCode: error instanceof ConfigInvalidError ? 'CONFIG_INVALID' : 'CONFIG_CLEANUP_FAILED'
      }
    }
    if (!synced.ok) {
      recordFile.sources[source] = {
        installationId: record?.installationId ?? `ins_${randomUUID().replaceAll('-', '')}`,
        installedAt: record?.installedAt ?? this.now(),
        hooksDigest: null,
        pendingRevoke: true,
        staleTrustHashes: null
      }
      this.writeRecordFile(recordFile)
      return { source, status: 'not_installed', reasonCode: 'REVOKE_PENDING' }
    }
    delete recordFile.sources[source]
    this.writeRecordFile(recordFile)
    return { source, status: 'not_installed', reasonCode: null }
  }

  private async reconcileUnlocked(
    source: ExternalTaskSource,
    sync: HookSourceSyncClient | null
  ): Promise<PetHookSourceStatus> {
    if (!this.supported) {
      await this.trySync(source, sync, {
        enabled: false,
        installationId: null,
        configState: 'unsupported',
        reasonCode: 'PLATFORM_UNSUPPORTED'
      })
      return { source, status: 'unsupported', reasonCode: 'PLATFORM_UNSUPPORTED' }
    }
    if (this.reporterPath === null) return { source, status: 'error', reasonCode: 'REPORTER_MISSING' }
    const recordFile = this.readRecordFile()
    const record = recordFile.sources[source]
    if (record?.pendingRevoke === true) {
      const pending = await this.finishRevoke(source, recordFile, sync)
      return pending ?? { source, status: 'not_installed', reasonCode: null }
    }
    const local = this.inspectLocal(source, record)
    const input = this.patchInputFor(local, record)
    if (local.state === 'not_installed' || local.state === 'unsupported') {
      await this.trySync(source, sync, input)
      return { source, status: local.state, reasonCode: local.reasonCode }
    }
    const synced = await this.trySync(source, sync, input)
    if (!synced.ok) return { source, status: 'error', reasonCode: 'SOURCE_SYNC_FAILED' }
    return this.combineStatus(source, local, synced.dto.status)
  }

  private combineStatus(
    source: ExternalTaskSource,
    local: LocalInspection,
    sidecarStatus: ExternalTaskSourceDto['status']
  ): PetHookSourceStatus {
    if (local.state === 'installed' && sidecarStatus === 'active') {
      return { source, status: 'active', reasonCode: null }
    }
    if (local.state === 'installed' && sidecarStatus === 'installed') {
      return { source, status: 'installed', reasonCode: 'AWAITING_SIGNAL' }
    }
    return { source, status: local.state, reasonCode: local.reasonCode }
  }

  private patchInputFor(
    local: LocalInspection,
    record: HookRecord | undefined
  ): PatchExternalTaskSourceInput {
    const enabled =
      local.state === 'installed' ||
      local.state === 'pending_trust' ||
      (local.state === 'error' && record !== undefined)
    const installationId = enabled ? (local.installationId ?? record?.installationId ?? null) : null
    const reasonCode =
      local.state === 'installed'
        ? null
        : local.state === 'unsupported'
          ? 'PLATFORM_UNSUPPORTED'
          : local.reasonCode
    return {
      enabled,
      installationId: installationId === undefined ? null : installationId,
      configState: local.state === 'error' ? 'error' : local.state,
      reasonCode
    }
  }

  private inspectLocal(source: ExternalTaskSource, record: HookRecord | undefined): LocalInspection {
    const path = this.configPath(source)
    if (!existsSync(path)) return this.missingConfigInspection(record)
    const config = this.readConfigForInspection(path, record)
    if (isLocalInspection(config)) return config
    if (this.reporterPath === null) return this.errorInspection('REPORTER_MISSING', record)
    const expected =
      record === undefined
        ? null
        : { installationId: record.installationId, command: this.command(source, record.installationId) }
    const analysis = this.analyzeLocalConfig(config.root, source, expected, record)
    if (isLocalInspection(analysis)) return analysis
    return this.classifyLocal(source, record, analysis, config)
  }

  private missingConfigInspection(record: HookRecord | undefined): LocalInspection {
    return record === undefined
      ? { state: 'not_installed', reasonCode: null, installationId: null }
      : { state: 'error', reasonCode: 'CONFIG_MISSING', installationId: record.installationId }
  }

  private errorInspection(reasonCode: string, record: HookRecord | undefined): LocalInspection {
    return { state: 'error', reasonCode, installationId: record?.installationId ?? null }
  }

  private readConfigForInspection(
    path: string,
    record: HookRecord | undefined
  ): { raw: string; root: Record<string, unknown> } | LocalInspection {
    let raw: string
    try {
      raw = readFileSync(path, 'utf8')
    } catch {
      return this.errorInspection('CONFIG_UNREADABLE', record)
    }
    try {
      return { raw, root: parseConfig(raw) }
    } catch {
      return this.errorInspection('CONFIG_INVALID', record)
    }
  }

  private analyzeLocalConfig(
    root: Record<string, unknown>,
    source: ExternalTaskSource,
    expected: ExpectedHook | null,
    record: HookRecord | undefined
  ): HookAnalysis | LocalInspection {
    try {
      return analyzeHooks(root, source, expected)
    } catch (error) {
      if (error instanceof ConfigInvalidError) return this.errorInspection('CONFIG_INVALID', record)
      throw error
    }
  }

  private classifyLocal(
    source: ExternalTaskSource,
    record: HookRecord | undefined,
    analysis: HookAnalysis,
    config: { raw: string; root: Record<string, unknown> }
  ): LocalInspection {
    if (record === undefined) {
      return analysis.anyOwn
        ? { state: 'error', reasonCode: 'INSTALL_RECORD_MISSING', installationId: null }
        : { state: 'not_installed', reasonCode: null, installationId: null }
    }
    if (!analysis.anyOwn) {
      return { state: 'error', reasonCode: 'CONFIG_MISSING', installationId: record.installationId }
    }
    if (!analysis.complete) {
      return {
        state: 'error',
        reasonCode: analysis.stale ? 'COMMAND_STALE' : 'PARTIAL_INSTALL',
        installationId: record.installationId
      }
    }
    if (source === 'claude') {
      return { state: 'installed', reasonCode: null, installationId: record.installationId }
    }
    const expected = {
      installationId: record.installationId,
      command: this.command(source, record.installationId)
    }
    return this.isCodexTrusted(config.root, config.raw, record, expected)
      ? { state: 'installed', reasonCode: null, installationId: record.installationId }
      : {
          state: 'pending_trust',
          reasonCode: 'HOOK_TRUST_REQUIRED',
          installationId: record.installationId
        }
  }

  private captureTrustHashes(root: Record<string, unknown>, expected: ExpectedHook): Record<string, string> {
    const trustedKeys = trustedStateKeys(root, 'codex', this.realHooksPath(), expected)
    if (trustedKeys === null) return {}
    const current = this.readCodexTrustedHashes()
    const snapshot: Record<string, string> = {}
    for (const key of trustedKeys.values()) {
      const hash = current.get(key)
      if (hash !== undefined) snapshot[key] = hash
    }
    return snapshot
  }

  private isCodexTrusted(
    root: Record<string, unknown>,
    raw: string,
    record: HookRecord,
    expected: ExpectedHook
  ): boolean {
    if (record.hooksDigest === null || sha256Hex(raw) !== record.hooksDigest) return false
    const trustedKeys = trustedStateKeys(root, 'codex', this.realHooksPath(), expected)
    if (trustedKeys === null) return false
    const current = this.readCodexTrustedHashes()
    for (const key of trustedKeys.values()) {
      const hash = current.get(key)
      if (hash === undefined) return false
      const stale = record.staleTrustHashes?.[key]
      if (stale !== undefined && stale === hash) return false
    }
    return true
  }

  private realHooksPath(): string {
    try {
      return realpathSync(this.codexHooksPath)
    } catch {
      return resolve(this.codexHooksPath)
    }
  }

  private readCodexTrustedHashes(): Map<string, string> {
    if (!existsSync(this.codexConfigPath)) return new Map()
    try {
      return readTrustedHashes(readFileSync(this.codexConfigPath, 'utf8'))
    } catch {
      return new Map()
    }
  }

  private mutateConfig(
    source: ExternalTaskSource,
    mutate: (root: Record<string, unknown>) => boolean
  ): boolean {
    const path = this.configPath(source)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existed = existsSync(path)
      const rawBefore = existed ? readFileSync(path, 'utf8') : null
      const root = rawBefore === null ? {} : parseConfig(rawBefore)
      const next = JSON.parse(JSON.stringify(root)) as Record<string, unknown>
      const changed = mutate(next)
      if (!changed) return false
      const mode = existed ? statSync(path).mode & 0o777 : 0o600
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const serialized = `${JSON.stringify(next, null, 2)}\n`
      const tmp = `${path}.agent2live.${process.pid}.${this.tmpCounter}.tmp`
      this.tmpCounter += 1
      writeFileSync(tmp, serialized, { encoding: 'utf8', mode })
      chmodSync(tmp, mode)
      const rawAfter = existsSync(path) ? readFileSync(path, 'utf8') : null
      if (rawAfter !== rawBefore) {
        rmSync(tmp, { force: true })
        continue
      }
      renameSync(tmp, path)
      return true
    }
    throw new ConfigConflictError()
  }

  private removeConfig(source: ExternalTaskSource): boolean {
    return this.mutateConfig(source, (root) => removeOwnHooks(root, source))
  }

  private recordFile(): HookRecordFile {
    return { schemaVersion: 'hook-installations/1', sources: {} }
  }

  private readRecordFile(): HookRecordFile {
    const file = this.recordFile()
    if (!existsSync(this.recordPath)) return file
    try {
      const parsed = JSON.parse(readFileSync(this.recordPath, 'utf8')) as unknown
      if (
        !isPlainObject(parsed) ||
        parsed.schemaVersion !== 'hook-installations/1' ||
        !isPlainObject(parsed.sources)
      ) {
        return file
      }
      for (const source of ['claude', 'codex'] as const) {
        const entry = parseRecordEntry(parsed.sources[source])
        if (entry !== null) file.sources[source] = entry
      }
      return file
    } catch {
      return this.recordFile()
    }
  }

  private writeRecordFile(file: HookRecordFile): void {
    mkdirSync(dirname(this.recordPath), { recursive: true, mode: 0o700 })
    if (Object.keys(file.sources).length === 0) {
      rmSync(this.recordPath, { force: true })
      return
    }
    const tmp = `${this.recordPath}.${process.pid}.${this.tmpCounter}.tmp`
    this.tmpCounter += 1
    writeFileSync(tmp, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.recordPath)
  }

  private async trySync(
    source: ExternalTaskSource,
    sync: HookSourceSyncClient | null,
    input: PatchExternalTaskSourceInput
  ): Promise<{ ok: true; dto: ExternalTaskSourceDto } | { ok: false }> {
    if (sync === null) return { ok: false }
    try {
      const dto = await sync.patchSource(source, input)
      return { ok: true, dto }
    } catch {
      return { ok: false }
    }
  }
}

function parseRecordEntry(value: unknown): HookRecord | null {
  if (!isPlainObject(value) || typeof value.installationId !== 'string') return null
  return {
    installationId: value.installationId,
    installedAt: typeof value.installedAt === 'number' ? value.installedAt : 0,
    hooksDigest: typeof value.hooksDigest === 'string' ? value.hooksDigest : null,
    pendingRevoke: value.pendingRevoke === true,
    staleTrustHashes: isPlainObject(value.staleTrustHashes)
      ? (value.staleTrustHashes as Record<string, string>)
      : null
  }
}

function isLocalInspection(value: object): value is LocalInspection {
  return 'state' in value
}

function parseConfig(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ConfigInvalidError()
  }
  if (!isPlainObject(parsed)) throw new ConfigInvalidError()
  return parsed
}
