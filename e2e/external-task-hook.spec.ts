import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { ApiClient, uniqueKey } from './helpers/api'
import { createHookE2eConfig, launchStudio, type HookE2eConfig, type StudioHandle } from './helpers/app'
import { createImportedPet, modelPackagePayload, waitForPetReady } from './helpers/pet'
import { petPage } from './support/windows'

test.describe.configure({ mode: 'serial' })

interface TaskItemBody {
  source: string
  projectLabel: string
  status: string
  activityLabel: string | null
}

interface TaskListBody {
  available: boolean
  items: TaskItemBody[]
  sources: Array<{ source: string; status: string; available: boolean; reasonCode: string | null }>
}

interface HookTurnContext {
  command: string
  api: ApiClient
  petId: string
  petPage: Page
  projectDir: string
}

function runHookCommand(
  command: string,
  payload: unknown
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(payload))
  })
}

function findOwnCommand(groups: unknown, configMarker: string): string | null {
  if (!Array.isArray(groups)) return null
  for (const group of groups) {
    const hooks = (group as { hooks?: unknown[] }).hooks
    if (!Array.isArray(hooks)) continue
    for (const handler of hooks) {
      const command = (handler as { command?: unknown }).command
      if (typeof command === 'string' && command.includes(configMarker)) return command
    }
  }
  return null
}

function claudeCommand(config: HookE2eConfig, event: string): string {
  const path = join(config.claudeConfigDir, 'settings.json')
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    hooks?: Record<string, unknown>
  }
  const command = findOwnCommand(parsed.hooks?.[event], 'hook-reporter.cjs')
  if (command === null) throw new Error(`missing Claude hook command for ${event}`)
  return command
}

function codexCommand(config: HookE2eConfig, event: string): string {
  const path = join(config.codexHome, 'hooks.json')
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { hooks?: Record<string, unknown> }
  const command = findOwnCommand(parsed.hooks?.[event], 'hook-reporter.cjs')
  if (command === null) throw new Error(`missing Codex hook command for ${event}`)
  return command
}

async function taskList(api: ApiClient, petId: string): Promise<TaskListBody> {
  return (await api.json<TaskListBody>('GET', `/api/v1/pets/${encodeURIComponent(petId)}/tasks`)).body
}

async function setupPetAndWindow(studio: StudioHandle): Promise<{ api: ApiClient; petId: string }> {
  const api = new ApiClient(studio.endpoint)
  const { pet } = await createImportedPet(api, '紫苑', modelPackagePayload('hook-e2e'))
  const launch = await api.json<{ launchId: string }>(
    'POST',
    `/api/v1/pets/${encodeURIComponent(pet.id)}/launches`,
    { headers: { 'idempotency-key': uniqueKey('hook-launch') } }
  )
  await studio.page.evaluate((launchId) => window.agent2live.openPet({ launchId }), launch.body.launchId)
  const petWin = await petPage(studio.app)
  await waitForPetReady(petWin)
  return { api, petId: pet.id }
}

async function enableMonitorSwitches(api: ApiClient, petId: string, studio: StudioHandle): Promise<void> {
  await studio.page.getByRole('switch', { name: '显示头顶任务条' }).waitFor({ state: 'visible' })
  await expect
    .poll(async () => {
      const response = await api.json<{ statusBarEnabled: boolean; completeAlertEnabled: boolean }>(
        'GET',
        `/api/v1/pets/${encodeURIComponent(petId)}/monitor-settings`
      )
      return response.body.statusBarEnabled && response.body.completeAlertEnabled
    })
    .toBe(true)
}

async function openSettingsWithSwitches(
  studio: StudioHandle,
  api: ApiClient,
  petId: string,
  petWin: Page
): Promise<void> {
  await studio.page.evaluate((id) => {
    window.location.hash = `#/pets/${id}`
  }, petId)
  await studio.page.locator('[data-hook-source="claude"]').waitFor({ state: 'visible', timeout: 15_000 })
  const statusSwitch = studio.page.getByRole('switch', { name: '显示头顶任务条' })
  await statusSwitch.click()
  await expect
    .poll(async () => {
      const response = await api.json<{ statusBarEnabled: boolean }>(
        'GET',
        `/api/v1/pets/${encodeURIComponent(petId)}/monitor-settings`
      )
      return response.body.statusBarEnabled
    })
    .toBe(true)
  await studio.page.getByRole('switch', { name: '任务完成提醒' }).click()
  await enableMonitorSwitches(api, petId, studio)
  await expect(petWin.locator('[data-pet-task-bar="true"]')).toBeVisible({ timeout: 10_000 })
}

async function installSource(studio: StudioHandle, source: 'claude' | 'codex'): Promise<void> {
  const row = studio.page.locator(`[data-hook-source="${source}"]`)
  await row.getByRole('button', { name: '链接' }).click()
  if (source === 'claude') {
    await expect(row.getByText('等待验证')).toBeVisible({ timeout: 20_000 })
  } else {
    await expect(row.getByText('等待审核')).toBeVisible({ timeout: 20_000 })
    await expect(row.getByText('在 Codex 中运行 /hooks 完成审核')).toBeVisible()
  }
}

function writeCodexTrust(codexHome: string): void {
  const hooksPath = realpathSync(join(codexHome, 'hooks.json'))
  const parsed = JSON.parse(readFileSync(hooksPath, 'utf8')) as {
    hooks: Record<string, unknown>
  }
  const eventNames: Array<[string, string]> = [
    ['UserPromptSubmit', 'user_prompt_submit'],
    ['PreToolUse', 'pre_tool_use'],
    ['PostToolUse', 'post_tool_use'],
    ['Stop', 'stop'],
    ['SessionEnd', 'session_end']
  ]
  const sections = eventNames.map(([eventName, snake]) => {
    const groups = parsed.hooks[eventName]
    const groupIndex = Array.isArray(groups)
      ? groups.findIndex((group) => findOwnCommand([group], 'hook-reporter.cjs') !== null)
      : -1
    if (groupIndex < 0) throw new Error(`missing Codex hook group for ${eventName}`)
    return `[hooks.state."${hooksPath}:${snake}:${groupIndex}:0"]\ntrusted_hash = "sha256:e2e-${snake}"`
  })
  writeFileSync(join(codexHome, 'config.toml'), `${sections.join('\n\n')}\n`)
}

function assertSecretsNotPersisted(dataDir: string, secrets: string[]): void {
  const files = ['app.sqlite', 'app.sqlite-wal']
    .map((name) => join(dataDir, name))
    .filter((path) => existsSync(path))
  for (const file of files) {
    const bytes = readFileSync(file)
    for (const secret of secrets) {
      expect(bytes.includes(Buffer.from(secret)), `${secret} leaked into ${file}`).toBe(false)
    }
  }
}

async function runClaudeTurn(context: HookTurnContext): Promise<void> {
  const { command, api, petId, petPage: petWin, projectDir } = context
  const base = {
    session_id: 'e2e-claude-session',
    prompt_id: 'e2e-claude-prompt-1',
    cwd: projectDir,
    transcript_path: '/tmp/e2e-transcript.jsonl',
    permission_mode: 'default'
  }
  const bar = petWin.locator('[data-pet-task-bar="true"]')
  const submit = await runHookCommand(command, {
    ...base,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'SECRET_PROMPT_E2E_CLAUDE'
  })
  expect(submit).toMatchObject({ code: 0, stdout: '' })
  await expect(bar).toContainText('Claude Code', { timeout: 10_000 })
  await expect(bar).toContainText('工作中')
  await expect(bar).toContainText('hook-project')
  const tool = await runHookCommand(command, {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: '/secret/e2e-file.ts', content: 'SECRET_TOOL_INPUT' },
    tool_use_id: 'call_e2e_1'
  })
  expect(tool).toMatchObject({ code: 0, stdout: '' })
  await expect.poll(async () => (await taskList(api, petId)).items[0]?.activityLabel).toBe('编辑文件')
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'SECRET_NOTIFICATION'
  })
  await expect(bar).toContainText('等待输入', { timeout: 10_000 })
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: '/secret/e2e-file.ts' },
    tool_response: { output: 'SECRET_TOOL_OUTPUT' },
    tool_use_id: 'call_e2e_1'
  })
  await expect(bar).toContainText('工作中', { timeout: 10_000 })
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'Stop',
    last_assistant_message: 'SECRET_ASSISTANT_REPLY',
    stop_hook_active: false
  })
  const bubble = petWin.locator('[data-pet-complete-bubble="true"]')
  await expect(bubble).toContainText('本轮已结束', { timeout: 10_000 })
  await expect.poll(async () => (await taskList(api, petId)).items.length).toBe(0)
}

async function runCodexTurn(context: HookTurnContext): Promise<void> {
  const { command, api, petId, petPage: petWin, projectDir } = context
  const base = {
    session_id: 'e2e-codex-thread',
    turn_id: 'e2e-codex-turn-1',
    cwd: projectDir,
    transcript_path: null,
    permission_mode: 'bypassPermissions'
  }
  const bar = petWin.locator('[data-pet-task-bar="true"]')
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'SECRET_PROMPT_E2E_CODEX'
  })
  await expect(bar).toContainText('Codex', { timeout: 10_000 })
  await expect(bar).toContainText('工作中')
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo SECRET_COMMAND' },
    tool_use_id: 'call_codex_e2e'
  })
  await expect.poll(async () => (await taskList(api, petId)).items[0]?.activityLabel).toBe('运行命令')
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo SECRET_COMMAND' },
    tool_response: { output: 'SECRET_CODEX_OUTPUT' },
    tool_use_id: 'call_codex_e2e'
  })
  await runHookCommand(command, {
    ...base,
    hook_event_name: 'Stop',
    last_assistant_message: 'SECRET_CODEX_REPLY',
    stop_hook_active: false
  })
  await expect(petWin.locator('[data-pet-complete-bubble="true"]')).toContainText('本轮已结束', {
    timeout: 10_000
  })
  await expect.poll(async () => (await taskList(api, petId)).items.length).toBe(0)
}

async function installAndRunClaude(
  studio: StudioHandle,
  api: ApiClient,
  petId: string,
  config: HookE2eConfig,
  projectDir: string,
  petWin: Page
): Promise<string> {
  await installSource(studio, 'claude')
  expect(existsSync(join(studio.dataDir, 'runtime', 'hook-reporter.json'))).toBe(true)
  const command = claudeCommand(config, 'PreToolUse')
  await runClaudeTurn({ command, api, petId, petPage: petWin, projectDir })
  await expect(studio.page.locator('[data-hook-source="claude"]').getByText('监听中')).toBeVisible({
    timeout: 15_000
  })
  const listed = await taskList(api, petId)
  expect(listed.sources.find((source) => source.source === 'claude')?.status).toBe('active')
  assertSecretsNotPersisted(studio.dataDir, [
    'SECRET_PROMPT_E2E_CLAUDE',
    'SECRET_TOOL_INPUT',
    'SECRET_TOOL_OUTPUT',
    'SECRET_ASSISTANT_REPLY',
    'SECRET_NOTIFICATION'
  ])
  return command
}

async function installAndRunCodex(
  studio: StudioHandle,
  api: ApiClient,
  petId: string,
  config: HookE2eConfig,
  projectDir: string,
  petWin: Page
): Promise<void> {
  await installSource(studio, 'codex')
  writeCodexTrust(config.codexHome)
  const row = studio.page.locator('[data-hook-source="codex"]')
  await expect(row.getByText('等待验证')).toBeVisible({ timeout: 20_000 })
  const command = codexCommand(config, 'PreToolUse')
  await runCodexTurn({ command, api, petId, petPage: petWin, projectDir })
  assertSecretsNotPersisted(studio.dataDir, [
    'SECRET_PROMPT_E2E_CODEX',
    'SECRET_COMMAND',
    'SECRET_CODEX_OUTPUT',
    'SECRET_CODEX_REPLY'
  ])
}

async function uninstallAndReplay(
  studio: StudioHandle,
  api: ApiClient,
  petId: string,
  config: HookE2eConfig,
  staleClaudeCommand: string,
  projectDir: string
): Promise<void> {
  const claudeRow = studio.page.locator('[data-hook-source="claude"]')
  await claudeRow.getByRole('button', { name: '取消链接' }).click()
  await expect(claudeRow.getByText('未链接')).toBeVisible({ timeout: 20_000 })
  const settings = readFileSync(join(config.claudeConfigDir, 'settings.json'), 'utf8')
  expect(settings.includes('hook-reporter.cjs')).toBe(false)
  const replay = await runHookCommand(staleClaudeCommand, {
    session_id: 'e2e-claude-replay',
    prompt_id: 'e2e-claude-replay',
    cwd: projectDir,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'SECRET_REPLAY'
  })
  expect(replay.code).toBe(0)
  expect((await taskList(api, petId)).items).toEqual([])
  const codexRow = studio.page.locator('[data-hook-source="codex"]')
  await codexRow.getByRole('button', { name: '取消链接' }).click()
  await expect(codexRow.getByText('未链接')).toBeVisible({ timeout: 20_000 })
  const hooks = JSON.parse(readFileSync(join(config.codexHome, 'hooks.json'), 'utf8')) as {
    hooks?: Record<string, unknown>
  }
  expect(JSON.stringify(hooks.hooks ?? {})).not.toContain('hook-reporter.cjs')
}

test('monitors installed Claude and Codex hooks end to end', async () => {
  test.setTimeout(180_000)
  const root = mkdtempSync(join(tmpdir(), 'agent2live-hook-e2e-'))
  const config = createHookE2eConfig(root)
  const projectDir = join(root, 'work', 'hook-project')
  const studio = await launchStudio('agent2live-hook-e2e-', { env: config.env })
  try {
    const { api, petId } = await setupPetAndWindow(studio)
    const petWin = await petPage(studio.app)
    await openSettingsWithSwitches(studio, api, petId, petWin)
    const staleClaudeCommand = await installAndRunClaude(studio, api, petId, config, projectDir, petWin)
    await petWin.getByRole('button', { name: '收起提醒' }).click()
    await installAndRunCodex(studio, api, petId, config, projectDir, petWin)
    await uninstallAndReplay(studio, api, petId, config, staleClaudeCommand, projectDir)
  } finally {
    await studio.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
