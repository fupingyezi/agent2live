import type Database from 'better-sqlite3'
import {
  fixedPresetForBaseUrl,
  providerCapabilitiesSchema,
  providerConfigSchema,
  providerModelProfileSchema,
  type ProviderModelProfile,
  type ProviderPresetId
} from '@agent2live/contracts'
import { mergePresetModels } from './connection-catalog'

const RETIRED_CAPABILITY_KEYS = new Set([
  'supportsStructuredOutputs',
  'supportsPromptCache',
  'supportsContextManagement'
])

export type ProviderConnectionConversionSkipReason =
  | 'capabilities_malformed'
  | 'catalog_invalid'
  | 'model_missing'
  | 'model_profile_invalid'

export interface ProviderConnectionConversionSkip {
  id: string
  reason: ProviderConnectionConversionSkipReason
}

export interface ProviderConnectionConversionReport {
  mode: 'preflight' | 'apply'
  connections: number
  rebuiltCatalogs: number
  defaults: number
  capabilityCleanups: number
  presets: number
  skipped: ProviderConnectionConversionSkip[]
}

interface ConversionRow {
  id: string
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  base_url: string | null
  model: string | null
  config_json: string
  capabilities_json: string
  preset_id: ProviderPresetId | null
}

interface RowUpdate {
  id: string
  row: ConversionRow
  configJson?: string
  capabilitiesJson?: string
  presetId?: ProviderPresetId
  rebuiltCatalog: boolean
  defaultAssigned: boolean
  capabilityCleaned: boolean
  presetAssigned: boolean
}

interface ParsedJson {
  ok: boolean
  value?: unknown
}

interface StrippedValue {
  value: unknown
  changed: boolean
}

interface CapabilitiesPlan {
  ok: boolean
  json?: string
  changed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(text: string): ParsedJson {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/** 递归移除已删除的能力开关；只在一次性转换中使用，读取路径按严格 schema 解析。 */
function stripRetiredCapabilityKeys(value: unknown): StrippedValue {
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((entry) => {
      const stripped = stripRetiredCapabilityKeys(entry)
      changed ||= stripped.changed
      return stripped.value
    })
    return { value: changed ? next : value, changed }
  }
  if (!isRecord(value)) return { value, changed: false }
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (RETIRED_CAPABILITY_KEYS.has(key)) {
      changed = true
      continue
    }
    const stripped = stripRetiredCapabilityKeys(entry)
    changed ||= stripped.changed
    next[key] = stripped.value
  }
  return { value: changed ? next : value, changed }
}

function classifyPresetId(row: ConversionRow, catalogBacked: boolean): ProviderPresetId | null {
  if (row.adapter === 'mock') return null
  // 目录服务中的旧行按命中的固定服务商端点归类；旧 API 单模型连接保持自定义，不补成固定预设。
  if (!catalogBacked) return 'custom'
  return fixedPresetForBaseUrl(row.base_url)?.id ?? 'custom'
}

function planCapabilitiesJson(json: string): CapabilitiesPlan {
  const parsed = parseJson(json)
  if (!parsed.ok) return { ok: true, changed: false }
  const stripped = stripRetiredCapabilityKeys(parsed.value)
  if (!stripped.changed) return { ok: true, changed: false }
  const parsedCapabilities = providerCapabilitiesSchema.safeParse(stripped.value)
  if (!parsedCapabilities.success) return { ok: false, changed: false }
  return { ok: true, changed: true, json: JSON.stringify(parsedCapabilities.data) }
}

function skipOf(
  row: ConversionRow,
  reason: ProviderConnectionConversionSkipReason
): ProviderConnectionConversionSkip {
  return { id: row.id, reason }
}

function planCatalogRow(
  row: ConversionRow,
  rawConfig: unknown
): RowUpdate | ProviderConnectionConversionSkip {
  const strippedConfig = stripRetiredCapabilityKeys(rawConfig)
  const parsedConfig = providerConfigSchema.safeParse(strippedConfig.value)
  if (!parsedConfig.success) return skipOf(row, 'catalog_invalid')
  const capabilities = planCapabilitiesJson(row.capabilities_json)
  if (!capabilities.ok) return skipOf(row, 'capabilities_malformed')

  const presetId = row.preset_id ?? classifyPresetId(row, true)
  const effective = mergePresetModels(presetId, parsedConfig.data.models)
  const storedDefault = parsedConfig.data.defaultModelId
  const defaultModelId =
    storedDefault !== null
      ? effective.some((model) => model.id === storedDefault)
        ? storedDefault
        : null
      : row.model !== null && effective.some((model) => model.id === row.model)
        ? row.model
        : null
  const nextConfigJson = JSON.stringify({
    schemaVersion: 'provider-config/1',
    models: parsedConfig.data.models,
    modelsRefreshedAt: parsedConfig.data.modelsRefreshedAt,
    defaultModelId
  })
  const presetAssigned = row.preset_id === null && presetId !== null
  return {
    id: row.id,
    row,
    ...(nextConfigJson === row.config_json ? {} : { configJson: nextConfigJson }),
    ...(capabilities.json === undefined ? {} : { capabilitiesJson: capabilities.json }),
    ...(presetAssigned && presetId !== null ? { presetId } : {}),
    rebuiltCatalog: false,
    defaultAssigned: defaultModelId !== storedDefault,
    capabilityCleaned: strippedConfig.changed || capabilities.changed,
    presetAssigned
  }
}

function planLegacyRow(row: ConversionRow): RowUpdate | ProviderConnectionConversionSkip {
  const parsedCapabilities = parseJson(row.capabilities_json)
  if (!parsedCapabilities.ok) return skipOf(row, 'capabilities_malformed')
  const strippedCapabilities = stripRetiredCapabilityKeys(parsedCapabilities.value)
  const capabilities = providerCapabilitiesSchema.safeParse(strippedCapabilities.value)
  if (!capabilities.success) return skipOf(row, 'capabilities_malformed')
  const modelId = row.model ?? (row.adapter === 'mock' ? `mock-${row.kind}` : null)
  if (modelId === null || modelId.length === 0) return skipOf(row, 'model_missing')
  const profile = providerModelProfileSchema.safeParse({
    id: modelId,
    name: null,
    kind: row.kind,
    adapter: row.adapter,
    capabilities: capabilities.data
  })
  if (!profile.success) return skipOf(row, 'model_profile_invalid')
  const presetId = row.preset_id ?? classifyPresetId(row, false)
  const configJson = JSON.stringify({
    schemaVersion: 'provider-config/1',
    models: [profile.data],
    modelsRefreshedAt: null,
    defaultModelId: modelId
  })
  const presetAssigned = row.preset_id === null && presetId !== null
  return {
    id: row.id,
    row,
    configJson,
    ...(strippedCapabilities.changed ? { capabilitiesJson: JSON.stringify(capabilities.data) } : {}),
    ...(presetAssigned && presetId !== null ? { presetId } : {}),
    rebuiltCatalog: true,
    defaultAssigned: true,
    capabilityCleaned: strippedCapabilities.changed,
    presetAssigned
  }
}

function planRow(row: ConversionRow): RowUpdate | ProviderConnectionConversionSkip {
  const parsedConfig = parseJson(row.config_json)
  const catalogClaimed =
    parsedConfig.ok && isRecord(parsedConfig.value) && Object.hasOwn(parsedConfig.value, 'schemaVersion')
  return catalogClaimed ? planCatalogRow(row, parsedConfig.value) : planLegacyRow(row)
}

function buildPlan(db: Database.Database): {
  updates: RowUpdate[]
  report: ProviderConnectionConversionReport
} {
  const rows = db
    .prepare(
      `select id, kind, adapter, base_url, model, config_json, capabilities_json, preset_id
       from provider_connections order by id`
    )
    .all() as ConversionRow[]
  const updates: RowUpdate[] = []
  const skipped: ProviderConnectionConversionSkip[] = []
  let connections = 0
  let rebuiltCatalogs = 0
  let defaults = 0
  let capabilityCleanups = 0
  let presets = 0
  for (const row of rows) {
    const planned = planRow(row)
    if ('reason' in planned) {
      skipped.push(planned)
      continue
    }
    if (planned.rebuiltCatalog) rebuiltCatalogs += 1
    if (planned.defaultAssigned) defaults += 1
    if (planned.capabilityCleaned) capabilityCleanups += 1
    if (planned.presetAssigned) presets += 1
    if (
      planned.configJson !== undefined ||
      planned.capabilitiesJson !== undefined ||
      planned.presetId !== undefined
    ) {
      connections += 1
      updates.push(planned)
    }
  }
  return {
    updates,
    report: {
      mode: 'preflight',
      connections,
      rebuiltCatalogs,
      defaults,
      capabilityCleanups,
      presets,
      skipped
    }
  }
}

/** 预检只计算转换结果与跳过清单，不写入数据库。 */
export function preflightProviderConnectionConversion(
  db: Database.Database
): ProviderConnectionConversionReport {
  return buildPlan(db).report
}

/**
 * 一次性把旧单模型连接转换为 `provider-config/1` 目录，并把目录内的默认模型、
 * 预设分类与废弃能力键写回：
 * - 无法解析或缺少 schemaVersion 的 config_json 才按 model/kind/adapter/capabilities_json 重建单模型目录；
 * - 合法空目录保持为空，不恢复用户清空的目录；
 * - 损坏目录、缺少模型或能力字段无法严格解析的连接保持原样并列入 skipped；
 * - 第二次运行没有待转换字段时返回全零计数，不修改已转换行的行版本。
 */
export function applyProviderConnectionConversion(db: Database.Database): ProviderConnectionConversionReport {
  const { updates, report } = buildPlan(db)
  const update = db.prepare(
    `update provider_connections
     set config_json = ?, capabilities_json = ?, preset_id = ?
     where id = ?`
  )
  const write = db.transaction(() => {
    for (const planned of updates) {
      update.run(
        planned.configJson ?? planned.row.config_json,
        planned.capabilitiesJson ?? planned.row.capabilities_json,
        planned.presetId ?? planned.row.preset_id,
        planned.id
      )
    }
  })
  write()
  return { ...report, mode: 'apply' }
}
