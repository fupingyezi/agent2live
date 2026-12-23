import type Database from 'better-sqlite3'
import {
  SEEDREAM_CAPABILITIES,
  getFixedProviderPreset,
  newId,
  normalizeProviderUrl,
  providerModelProfileSchema,
  providerModelProfilesSchema,
  type CreateProviderConnectionInput,
  type ProviderConfig,
  type ProviderConnectionDto,
  type ProviderModelProfile,
  type ProviderModelSelection,
  type ProviderPresetId,
  type UpdateProviderConnectionInput
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { Clock } from '../../../platform/services/clock'
import type { AuditService } from '../../../platform/services/audit'
import type { RequestIds } from '../../../platform/services/request-ids'
import { withEvents, type EventBuffer } from '../../../platform/services/events-buffer'
import type { EventStore } from '../../../platform/events/store'
import {
  mergePresetModels,
  parseProviderConfig,
  presetOfRow,
  readConnectionCatalog,
  selectCatalogModel
} from './connection-catalog'

export type { ProviderConnectionDto }

export interface ProviderConnectionRow {
  id: string
  label: string
  kind: 'chat' | 'image'
  adapter: ProviderConnectionDto['adapter']
  base_url: string | null
  model: string | null
  secret_ref: string | null
  config_json: string
  capabilities_json: string
  enabled: number
  created_at: number
  updated_at: number
  row_version: number
  preset_id: ProviderPresetId | null
}

interface ConnectionServiceDeps {
  db: Database.Database
  events: EventStore
  audit: AuditService
  clock: Clock
}

interface CreateProfile {
  baseUrl: string | null | undefined
  presetId: ProviderPresetId | null
  models: ProviderModelProfile[]
  defaultModelId: string | null
}

interface UpdateFields {
  baseUrl: string | null | undefined
  secretRef: string | null
  enabled: boolean
}

function configJsonFor(
  models: ProviderModelProfile[],
  refreshedAt: number | null,
  defaultModelId: string | null
): string {
  const parsed = providerModelProfilesSchema.parse(models)
  return JSON.stringify({
    schemaVersion: 'provider-config/1',
    models: parsed,
    modelsRefreshedAt: refreshedAt,
    defaultModelId
  })
}

/** 旧单模型创建按 model 与 capabilities 生成单模型目录，Mock 缺模型时沿用 mock-<kind>。 */
function legacyCreateModels(input: CreateProviderConnectionInput): ProviderModelProfile[] {
  const modelId = input.model ?? (input.adapter === 'mock' ? `mock-${input.kind}` : null)
  if (modelId === null) {
    throw new AppError('REQUEST_INVALID', { reason: 'model is required' })
  }
  if (input.capabilities === undefined) {
    throw new AppError('REQUEST_INVALID', { reason: 'capabilities are required' })
  }
  const profile = providerModelProfileSchema.safeParse({
    id: modelId,
    name: null,
    kind: input.kind,
    adapter: input.adapter,
    capabilities: input.capabilities
  })
  if (!profile.success) {
    throw new AppError('REQUEST_INVALID', {
      reason: 'single-model capabilities do not match the connection'
    })
  }
  return [profile.data]
}

function resolveCreateBase(input: CreateProviderConnectionInput): {
  baseUrl: string | null | undefined
  presetId: ProviderPresetId | null
} {
  const preset = input.presetId && input.presetId !== 'custom' ? getFixedProviderPreset(input.presetId) : null
  return {
    baseUrl: preset ? preset.baseUrl : normalizeProviderBaseUrl(input.adapter, input.baseUrl),
    presetId: input.presetId ?? (input.adapter === 'mock' ? null : 'custom')
  }
}

function resolveCreateDefaultModelId(
  input: CreateProviderConnectionInput,
  models: ProviderModelProfile[],
  presetId: ProviderPresetId | null
): string | null {
  const effective = mergePresetModels(presetId, models)
  if (input.defaultModelId !== undefined) {
    if (!effective.some((model) => model.id === input.defaultModelId)) {
      throw new AppError('REQUEST_INVALID', { reason: 'defaultModelId is not in the model catalog' })
    }
    return input.defaultModelId
  }
  if (input.models === undefined) return models[0]!.id
  return input.model !== undefined && effective.some((model) => model.id === input.model) ? input.model : null
}

function resolveCreateProfile(input: CreateProviderConnectionInput): CreateProfile {
  const { baseUrl, presetId } = resolveCreateBase(input)
  const models =
    input.models !== undefined ? providerModelProfilesSchema.parse(input.models) : legacyCreateModels(input)
  assertModelsMatchConnection(models, input.adapter, presetId, input.kind)
  validateConnection({
    adapter: input.adapter,
    kind: input.kind,
    baseUrl,
    secretRef: input.secretRef,
    enabled: input.enabled
  })
  return {
    baseUrl,
    presetId,
    models,
    defaultModelId: resolveCreateDefaultModelId(input, models, presetId)
  }
}

function insertProviderConnection(
  deps: ConnectionServiceDeps,
  input: CreateProviderConnectionInput,
  profile: CreateProfile,
  configJson: string,
  now: number,
  events: EventBuffer,
  ids: RequestIds
): ProviderConnectionDto {
  const id = newId('providerConnection')
  deps.db
    .prepare(
      `insert into provider_connections
       (id, label, kind, adapter, base_url, model, secret_ref, config_json, capabilities_json, enabled,
        created_at, updated_at, row_version, preset_id)
       values (?, ?, ?, ?, ?, null, ?, ?, '{}', ?, ?, ?, 1, ?)`
    )
    .run(
      id,
      input.label,
      input.kind,
      input.adapter,
      profile.baseUrl ?? null,
      input.secretRef ?? null,
      configJson,
      input.enabled ? 1 : 0,
      now,
      now,
      profile.presetId
    )
  deps.audit.append({
    actor: { kind: 'local-user' },
    action: 'provider.created',
    targetType: 'provider_connection',
    targetId: id,
    outcome: 'success',
    requestId: ids.requestId,
    traceId: ids.traceId,
    metadata: {
      adapter: input.adapter,
      kind: input.kind,
      credentialConfigured: Boolean(input.secretRef)
    }
  })
  events.append({
    type: 'provider.created',
    scopeKind: 'system',
    scopeId: 'system',
    payload: { connectionId: id, kind: input.kind, adapter: input.adapter },
    requestId: ids.requestId,
    traceId: ids.traceId
  })
  return toDto(
    deps.db.prepare('select * from provider_connections where id = ?').get(id) as ProviderConnectionRow
  )
}

function assertFixedPresetBaseUrl(
  current: ProviderConnectionRow,
  patch: UpdateProviderConnectionInput
): void {
  if (patch.baseUrl === undefined) return
  const preset = presetOfRow(current)
  if (!preset) return
  const nextBaseUrl = normalizeProviderBaseUrl(current.adapter, patch.baseUrl)
  if (normalizeProviderUrl(nextBaseUrl ?? '') !== normalizeProviderUrl(preset.baseUrl)) {
    throw new AppError('REQUEST_INVALID', { reason: 'fixed provider base URL cannot be changed' })
  }
}

function resolveUpdateDefaultModelId(
  currentConfig: ProviderConfig,
  patch: UpdateProviderConnectionInput,
  effective: ProviderModelProfile[]
): string | null {
  if (patch.defaultModelId !== undefined) {
    if (patch.defaultModelId !== null && !effective.some((model) => model.id === patch.defaultModelId)) {
      throw new AppError('REQUEST_INVALID', { reason: 'defaultModelId is not in the model catalog' })
    }
    return patch.defaultModelId
  }
  if (patch.models === undefined) return currentConfig.defaultModelId
  return currentConfig.defaultModelId !== null &&
    effective.some((model) => model.id === currentConfig.defaultModelId)
    ? currentConfig.defaultModelId
    : null
}

function persistProviderUpdate(
  deps: ConnectionServiceDeps,
  current: ProviderConnectionRow,
  patch: UpdateProviderConnectionInput,
  next: UpdateFields,
  configJson: string,
  expectedVersion: number,
  now: number,
  events: EventBuffer,
  ids: RequestIds
): ProviderConnectionDto {
  const result = deps.db
    .prepare(
      `update provider_connections set label = ?, base_url = ?, secret_ref = ?, enabled = ?,
       config_json = ?, updated_at = ?, row_version = row_version + 1
       where id = ? and row_version = ?`
    )
    .run(
      patch.label ?? current.label,
      next.baseUrl,
      next.secretRef,
      next.enabled ? 1 : 0,
      configJson,
      now,
      current.id,
      expectedVersion
    )
  if (result.changes !== 1) {
    throw new AppError('ROW_VERSION_CONFLICT', { expected: expectedVersion })
  }
  deps.audit.append({
    actor: { kind: 'local-user' },
    action: 'provider.updated',
    targetType: 'provider_connection',
    targetId: current.id,
    outcome: 'success',
    requestId: ids.requestId,
    traceId: ids.traceId,
    metadata: { rowVersion: expectedVersion + 1 }
  })
  events.append({
    type: 'provider.updated',
    scopeKind: 'system',
    scopeId: 'system',
    payload: { connectionId: current.id, rowVersion: expectedVersion + 1 },
    requestId: ids.requestId,
    traceId: ids.traceId
  })
  return toDto(
    deps.db
      .prepare('select * from provider_connections where id = ?')
      .get(current.id) as ProviderConnectionRow
  )
}

function validateSeedreamModels(models: ProviderModelProfile[]): void {
  const allowed = new Set(SEEDREAM_CAPABILITIES.image!.sizes)
  for (const model of models) {
    if (model.adapter !== 'seedream') continue
    const image = model.capabilities.image
    if (!image) {
      throw new AppError('REQUEST_INVALID', { reason: 'seedream requires image capabilities' })
    }
    if (image.maxReferenceImages > 14) {
      throw new AppError('REQUEST_INVALID', { reason: 'seedream max refs is 14' })
    }
    if (image.maxCount > 4) {
      throw new AppError('REQUEST_INVALID', { reason: 'seedream max count is 4' })
    }
    if (image.sizes.some((size) => !allowed.has(size))) {
      throw new AppError('REQUEST_INVALID', { reason: 'unsupported seedream size' })
    }
  }
}

function assertModelAdapters(
  models: ProviderModelProfile[],
  connectionAdapter: ProviderConnectionRow['adapter']
): void {
  for (const model of models) {
    if (connectionAdapter === 'mock' && model.adapter !== 'mock') {
      throw new AppError('REQUEST_INVALID', { reason: 'mock connection requires mock models' })
    }
    if (connectionAdapter !== 'mock' && model.adapter === 'mock') {
      throw new AppError('REQUEST_INVALID', { reason: 'real connection cannot use mock models' })
    }
  }
}

/** Ark 连接保留 chat 分类，混合目录仍可选 image；只有纯图像目录允许 seedream/image 形态。 */
function assertArkModels(
  models: ProviderModelProfile[],
  connectionAdapter: ProviderConnectionRow['adapter'],
  kind: 'chat' | 'image'
): void {
  if (connectionAdapter === 'seedream') {
    if (kind !== 'image' || models.some((model) => model.kind !== 'image' || model.adapter !== 'seedream')) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'image-only Ark connections require Seedream image models'
      })
    }
    return
  }
  if (connectionAdapter !== 'openai-compatible') {
    throw new AppError('REQUEST_INVALID', { reason: 'ark connections use chat or image adapters' })
  }
  if (kind !== 'chat') {
    throw new AppError('REQUEST_INVALID', { reason: 'ark chat connections use the chat kind' })
  }
  const invalid = models.some(
    (model) =>
      !(
        (model.kind === 'chat' && model.adapter === 'openai-compatible') ||
        (model.kind === 'image' && model.adapter === 'seedream')
      )
  )
  if (invalid) {
    throw new AppError('REQUEST_INVALID', { reason: 'ark models must be chat or Seedream images' })
  }
}

function assertChatPresetModels(
  models: ProviderModelProfile[],
  connectionAdapter: ProviderConnectionRow['adapter']
): void {
  if (connectionAdapter !== 'openai-compatible') {
    throw new AppError('REQUEST_INVALID', { reason: 'preset requires the openai-compatible adapter' })
  }
  if (models.some((model) => model.kind !== 'chat' || model.adapter !== 'openai-compatible')) {
    throw new AppError('REQUEST_INVALID', { reason: 'preset only supports chat models' })
  }
}

function assertModelsMatchConnection(
  models: ProviderModelProfile[],
  connectionAdapter: ProviderConnectionRow['adapter'],
  presetId: ProviderPresetId | null,
  kind: 'chat' | 'image'
): void {
  if (models.length === 0) return
  assertModelAdapters(models, connectionAdapter)
  validateSeedreamModels(models)
  if (presetId === 'volcengine-ark') {
    assertArkModels(models, connectionAdapter, kind)
    return
  }
  if (presetId !== null && presetId !== 'custom') {
    assertChatPresetModels(models, connectionAdapter)
    return
  }
  if (
    connectionAdapter !== 'mock' &&
    models.some((model) => model.kind !== kind || model.adapter === 'mock')
  ) {
    throw new AppError('REQUEST_INVALID', { reason: 'custom models must match the connection kind' })
  }
}

function validateConnection(input: {
  adapter: ProviderConnectionDto['adapter']
  kind: 'chat' | 'image'
  baseUrl: string | null | undefined
  secretRef: string | null | undefined
  enabled: boolean
}): void {
  if (input.adapter === 'seedream' && input.kind !== 'image') {
    throw new AppError('REQUEST_INVALID', { reason: 'seedream requires image connections' })
  }
  if (input.adapter === 'openai-compatible') {
    if (input.kind !== 'chat') {
      throw new AppError('REQUEST_INVALID', { reason: 'openai-compatible requires chat connections' })
    }
    if (!input.baseUrl) throw new AppError('REQUEST_INVALID', { reason: 'baseUrl is required' })
  }
  if (input.adapter !== 'mock' && input.enabled && !input.secretRef) {
    throw new AppError('PROVIDER_NOT_CONFIGURED', {})
  }
}

function toDto(row: ProviderConnectionRow): ProviderConnectionDto {
  const catalog = readConnectionCatalog(row)
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    adapter: row.adapter,
    baseUrl: row.base_url,
    presetId: row.preset_id,
    defaultModelId: catalog.defaultModelId,
    enabled: Boolean(row.enabled),
    models: catalog.models,
    modelsRefreshedAt: catalog.modelsRefreshedAt,
    hasSecret: Boolean(row.secret_ref),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    rowVersion: row.row_version
  }
}

export class ProviderConnectionService {
  constructor(private readonly deps: ConnectionServiceDeps) {}

  list(): ProviderConnectionDto[] {
    return (
      this.deps.db
        .prepare('select * from provider_connections order by created_at')
        .all() as ProviderConnectionRow[]
    ).map(toDto)
  }

  get(id: string): ProviderConnectionDto {
    return toDto(this.row(id))
  }

  getRow(id: string): ProviderConnectionRow {
    return this.row(id)
  }

  modelsForRow(row: ProviderConnectionRow): ProviderModelProfile[] {
    return readConnectionCatalog(row).models
  }

  resolveModel(
    connectionId: string,
    kind: 'chat' | 'image',
    modelId?: string,
    options: { requireVision?: boolean } = {}
  ): ProviderModelSelection {
    const row = this.row(connectionId)
    if (!row.enabled) throw new AppError('PROVIDER_NOT_CONFIGURED', { connectionId })
    const catalog = readConnectionCatalog(row)
    const explicit =
      modelId === undefined
        ? null
        : (catalog.models.find(
            (model) =>
              model.id === modelId &&
              model.kind === kind &&
              (options.requireVision !== true || model.capabilities.chat?.supportsVision === true)
          ) ?? null)
    const selected =
      modelId === undefined
        ? selectCatalogModel(catalog.models, catalog.defaultModelId, kind, options)
        : explicit
    if (!selected) {
      throw new AppError('PROVIDER_MODEL_NOT_AVAILABLE', {
        connectionId,
        kind,
        ...(modelId === undefined ? {} : { modelId })
      })
    }
    return {
      providerConnectionId: row.id,
      modelId: selected.id,
      adapter: selected.adapter,
      capabilities: selected.capabilities
    }
  }

  private row(id: string): ProviderConnectionRow {
    const row = this.deps.db.prepare('select * from provider_connections where id = ?').get(id) as
      | ProviderConnectionRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'providerConnection' })
    return row
  }

  create(input: CreateProviderConnectionInput, ids: RequestIds): ProviderConnectionDto {
    const profile = resolveCreateProfile(input)
    const now = this.deps.clock.now()
    const configJson = configJsonFor(
      profile.models,
      input.models === undefined ? null : now,
      profile.defaultModelId
    )
    return withEvents(this.deps.db, this.deps.events, (events) =>
      insertProviderConnection(this.deps, input, profile, configJson, now, events, ids)
    )
  }

  update(
    id: string,
    patch: UpdateProviderConnectionInput,
    expectedVersion: number,
    ids: RequestIds
  ): ProviderConnectionDto {
    const current = this.row(id)
    if (current.row_version !== expectedVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedVersion,
        actual: current.row_version
      })
    }
    assertFixedPresetBaseUrl(current, patch)
    const currentConfig = parseProviderConfig(current.config_json)
    const storedModels =
      patch.models === undefined ? currentConfig.models : providerModelProfilesSchema.parse(patch.models)
    if (patch.models !== undefined) {
      assertModelsMatchConnection(storedModels, current.adapter, current.preset_id, current.kind)
    }
    const effective = mergePresetModels(current.preset_id, storedModels)
    const defaultModelId = resolveUpdateDefaultModelId(currentConfig, patch, effective)
    const next: UpdateFields = {
      baseUrl:
        patch.baseUrl === undefined
          ? current.base_url
          : normalizeProviderBaseUrl(current.adapter, patch.baseUrl),
      secretRef: patch.secretRef === undefined ? current.secret_ref : patch.secretRef,
      enabled: patch.enabled === undefined ? Boolean(current.enabled) : patch.enabled
    }
    validateConnection({
      adapter: current.adapter,
      kind: current.kind,
      baseUrl: next.baseUrl,
      secretRef: next.secretRef,
      enabled: next.enabled
    })
    const now = this.deps.clock.now()
    const configJson =
      patch.models === undefined && defaultModelId === currentConfig.defaultModelId
        ? current.config_json
        : configJsonFor(
            storedModels,
            patch.models === undefined ? currentConfig.modelsRefreshedAt : now,
            defaultModelId
          )
    return withEvents(this.deps.db, this.deps.events, (events) =>
      persistProviderUpdate(this.deps, current, patch, next, configJson, expectedVersion, now, events, ids)
    )
  }
}

const SEEDREAM_IMAGE_ENDPOINT = '/images/generations'

/**
 * Seedream treats baseUrl as the API root and appends /images/generations itself.
 * Provider docs show the full endpoint, so accept that shape by stripping the
 * endpoint users copy, and reject URLs that embed it somewhere we cannot cleanly
 * normalize rather than storing a connection that doubles the path at runtime.
 */
export function normalizeProviderBaseUrl(
  adapter: ProviderConnectionDto['adapter'],
  baseUrl: string | null | undefined
): string | null | undefined {
  if (adapter !== 'seedream' || !baseUrl) return baseUrl
  let normalized = baseUrl.replace(/\/+$/, '')
  while (normalized.endsWith(SEEDREAM_IMAGE_ENDPOINT)) {
    normalized = normalized.slice(0, -SEEDREAM_IMAGE_ENDPOINT.length).replace(/\/+$/, '')
  }
  if (normalized.includes(SEEDREAM_IMAGE_ENDPOINT)) {
    throw new AppError('REQUEST_INVALID', {
      reason: 'seedream baseUrl must be the API root, not an /images/generations endpoint'
    })
  }
  return normalized
}
