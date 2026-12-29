import type Database from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import {
  toolSettingSchema,
  type AssistantToolStatus,
  type PendingToolReview,
  type PermissionCapability,
  type PermissionDecision,
  type ToolSetting
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import { TOOL_IDS_BY_FEATURE, toolFeatureOf } from '../../platform/agent/tool-selection'
import { assistantTools, declaredToolIds } from './assistant-selection'
import type { FileGrantService } from '../../platform/services/file-grants'

interface Dependencies {
  db: Database.Database
  files: FileGrantService
  web: { available(): boolean; boundModelName(): string | null }
  sandbox: { availability(): Promise<{ available: boolean; reason?: string | null }> }
  bash?: { availability(): Promise<{ available: boolean }> }
  permission: (name: PermissionCapability) => PermissionDecision
}

interface Run {
  definitionId: string
  scope: { kind: string; id: string }
  sessionId: string
}

type Feature = ToolSetting['feature']

function supported(id: string, feature: string): feature is Feature {
  const features: readonly string[] | undefined = assistantTools[id as ToolSetting['assistant']]
  return Array.isArray(features) && features.includes(feature)
}

function capability(feature: Feature): PermissionCapability | null {
  switch (feature) {
    case 'files':
      return 'files'
    case 'web':
      return 'network'
    case 'bash':
    case 'sandbox':
      return 'commands'
    case 'memory':
      return 'pet'
    default:
      return null
  }
}

function preferences(db: Database.Database) {
  function read(assistant: string, feature: Feature) {
    const row = db
      .prepare('select enabled,version from agent_tool_settings where assistant=? and feature=?')
      .get(assistant, feature) as { enabled: number; version: number } | undefined
    return {
      enabled: row ? !!row.enabled : feature !== 'web' && feature !== 'sandbox' && feature !== 'bash',
      version: row?.version ?? 0
    }
  }
  const update = db.transaction(({ assistant, feature, enabled, version }: ToolSetting) => {
    if (read(assistant, feature).version !== version) throw new AppError('ROW_VERSION_CONFLICT')
    db.prepare(
      'insert into agent_tool_settings values(?,?,?,?) on conflict(assistant,feature) do update set enabled=excluded.enabled,version=excluded.version'
    ).run(assistant, feature, Number(enabled), version + 1)
  })
  return { read, update }
}

type ReadPreference = ReturnType<typeof preferences>['read']
function allowed(deps: Dependencies, read: ReadPreference, id: string, feature: Feature) {
  if (!supported(id, feature) || !read(id, feature).enabled) return false
  const cap = capability(feature)
  return !cap || deps.permission(cap) !== 'deny'
}

async function probe(sandbox: Dependencies['sandbox']) {
  try {
    return (await sandbox.availability()).available ? null : '系统沙箱不可用'
  } catch {
    return '沙箱探测失败'
  }
}

function reasonFor(deps: Dependencies, value: ToolSetting, sandboxReason: string | null) {
  const { assistant, feature, enabled } = value
  if (!enabled) return '已关闭'
  const cap = capability(feature)
  if (cap && deps.permission(cap) === 'deny') return '全局权限已拒绝'
  if (feature === 'web' && !deps.web.available()) return '请绑定搜索服务'
  if (feature === 'sandbox') return sandboxReason
  if (feature !== 'files') return null
  return deps.files.catalog().some((item) => item.target.definitionId === assistant)
    ? '仅限已授权范围'
    : '请先选择目录'
}

async function statuses(deps: Dependencies, read: ReadPreference) {
  const result: AssistantToolStatus[] = []
  const assistants = Object.keys(assistantTools) as ToolSetting['assistant'][]
  const sandboxReason = assistants.some((id) => allowed(deps, read, id, 'sandbox'))
    ? await probe(deps.sandbox)
    : null
  for (const assistant of assistants) {
    for (const feature of assistantTools[assistant]) {
      const value = { assistant, feature, ...read(assistant, feature) }
      result.push({ ...value, reason: reasonFor(deps, value, sandboxReason) })
    }
  }
  return result
}

function checkTool(deps: Dependencies, read: ReadPreference, run: Run, ready: boolean, toolId: string) {
  if (toolId.startsWith('mcp.')) return toolId !== deps.web.boundModelName()
  const name = toolFeatureOf(toolId)
  if (name === undefined) return true
  if (Object.hasOwn(assistantTools, run.definitionId)) {
    if (!allowed(deps, read, run.definitionId, name)) return false
  } else {
    // 非助手定义（如 Live2D 准备阶段）不受助手功能开关控制，只受全局权限与资源前提约束。
    const cap = capability(name)
    if (cap !== null && deps.permission(cap) === 'deny') return false
  }
  if (name === 'files') return deps.files.list(run).length > 0
  if (name === 'web') return deps.web.available()
  return name !== 'sandbox' || ready
}

export function createToolSettings(deps: Dependencies) {
  const { db } = deps
  const previews = new Map<string, string>()
  const { read, update } = preferences(db)
  const list = async () => {
    const rows = await statuses(deps, read)
    for (const row of rows) {
      if (row.feature === 'bash' && row.enabled && row.reason === null)
        row.reason = deps.bash ? await probe(deps.bash) : '命令沙箱不可用'
    }
    return rows
  }
  const enabled = (id: string, feature: Feature) => allowed(deps, read, id, feature)
  async function filter(run: Run, allowedTools = declaredToolIds(run.definitionId)) {
    const selected = (feature: Feature) =>
      TOOL_IDS_BY_FEATURE[feature].some((id) => allowedTools.includes(id))
    const bashReady =
      selected('bash') &&
      enabled(run.definitionId, 'bash') &&
      deps.bash !== undefined &&
      (await probe(deps.bash)) === null
    const canUseScript = Object.hasOwn(assistantTools, run.definitionId)
      ? enabled(run.definitionId, 'sandbox')
      : deps.permission('commands') !== 'deny'
    const ready = selected('sandbox') && canUseScript && (await probe(deps.sandbox)) === null
    return (id: string) =>
      toolFeatureOf(id) === 'bash'
        ? bashReady && enabled(run.definitionId, 'bash')
        : checkTool(deps, read, run, ready, id)
  }
  function pending() {
    const rows = db
      .prepare(
        "select a.id,a.tool_id as toolId,a.review_kind as reviewKind,r.definition_id as assistant,r.scope_id as scopeId from agent_approvals a join agent_runs r on r.id=a.run_id where a.review_kind is not null and a.status='pending' and r.status='waiting_approval' order by a.created_at,a.id"
      )
      .all() as Omit<PendingToolReview, 'surface' | 'preview'>[]
    return rows.map(
      (row): PendingToolReview => ({ ...row, surface: 'review', preview: previews.get(row.id) ?? '' })
    )
  }
  function updateSetting(value: ToolSetting) {
    if (!supported(value.assistant, value.feature)) throw new AppError('REQUEST_INVALID')
    update(value)
  }
  return { enabled, filter, list, update: updateSetting, previews, pending }
}

export function registerToolSettings(app: FastifyInstance, settings: ReturnType<typeof createToolSettings>) {
  app.get('/api/v1/agent-tool-settings', () => settings.list())
  app.patch('/api/v1/agent-tool-settings', async (request) => {
    settings.update(toolSettingSchema.parse(request.body))
    return settings.list()
  })
  app.get('/api/v1/agent-tool-reviews', async () => settings.pending())
}
