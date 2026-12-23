import type Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { SEEDREAM_CAPABILITIES, type ProviderCapabilities } from '@agent2live/contracts'
import {
  ProviderConnectionService,
  applyProviderConnectionConversion,
  preflightProviderConnectionConversion
} from '../../../src/domains/provider'
import { AuditService } from '../../../src/platform/services/audit'
import { createTestDatabase } from '../../helpers/app'

const SECRET_REF = 'sec_01J00000000000000000000000'

const CHAT_CAPABILITIES = {
  schemaVersion: 'provider-capabilities/1',
  chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
} satisfies ProviderCapabilities

const IMAGE_CAPABILITIES = {
  schemaVersion: 'provider-capabilities/1',
  image: {
    maxReferenceImages: 4,
    maxPromptChars: 20_000,
    supportsNegativePrompt: false,
    supportsWeightSyntax: false,
    supportsSeed: true,
    maxCount: 4,
    sizes: ['1024x1024']
  }
} satisfies ProviderCapabilities

const LEGACY_CHAT_CAPABILITIES = {
  schemaVersion: 'provider-capabilities/1',
  chat: {
    maxImages: 8,
    maxPromptChars: 20_000,
    supportsVision: true,
    supportsStructuredOutputs: true,
    supportsPromptCache: true,
    supportsContextManagement: true
  }
}

interface InsertRow {
  id: string
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  baseUrl?: string | null
  model?: string | null
  secretRef?: string | null
  configJson?: string
  capabilitiesJson?: string
  enabled?: boolean
  presetId?: string | null
}

function insertConnection(db: Database.Database, row: InsertRow): string {
  db.prepare(
    `insert into provider_connections
     (id, label, kind, adapter, base_url, model, secret_ref, config_json, capabilities_json, enabled,
      created_at, updated_at, row_version, preset_id)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, 100, 3, ?)`
  ).run(
    row.id,
    row.id,
    row.kind,
    row.adapter,
    row.baseUrl ?? null,
    row.model ?? null,
    row.secretRef ?? null,
    row.configJson ?? '{}',
    row.capabilitiesJson ?? JSON.stringify(CHAT_CAPABILITIES),
    row.enabled === false ? 0 : 1,
    row.presetId ?? null
  )
  return row.id
}

function dumpRow(db: Database.Database, id: string): Record<string, unknown> {
  return db.prepare('select * from provider_connections where id = ?').get(id) as Record<string, unknown>
}

function parsedConfig(db: Database.Database, id: string): Record<string, unknown> {
  return JSON.parse(String(dumpRow(db, id)['config_json'])) as Record<string, unknown>
}

function serviceFor(db: Database.Database): ProviderConnectionService {
  const clock = { now: () => 1_700_000_000_000 }
  return new ProviderConnectionService({
    db,
    events: { append: () => undefined } as never,
    audit: new AuditService(db, clock),
    clock
  })
}

function chatModel(id: string) {
  return {
    id,
    name: null,
    kind: 'chat' as const,
    adapter: 'openai-compatible' as const,
    capabilities: CHAT_CAPABILITIES
  }
}

function legacyConversionFixture() {
  const { db } = createTestDatabase()
  const brokenJson = insertConnection(db, {
    id: 'conn_broken_json',
    kind: 'chat',
    adapter: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'broken-chat',
    secretRef: SECRET_REF,
    configJson: '{not-json',
    capabilitiesJson: JSON.stringify(LEGACY_CHAT_CAPABILITIES)
  })
  const emptyObject = insertConnection(db, {
    id: 'conn_empty_object',
    kind: 'chat',
    adapter: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'object-chat',
    secretRef: SECRET_REF,
    configJson: '{}',
    capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
  })
  const existingCatalog = insertConnection(db, {
    id: 'conn_catalog',
    kind: 'chat',
    adapter: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'my-extra-model',
    secretRef: SECRET_REF,
    configJson: JSON.stringify({
      schemaVersion: 'provider-config/1',
      models: [chatModel('my-extra-model')],
      modelsRefreshedAt: 111
    }),
    capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
  })
  const before = {
    brokenJson: dumpRow(db, brokenJson),
    emptyObject: dumpRow(db, emptyObject),
    existingCatalog: dumpRow(db, existingCatalog)
  }
  return { db, brokenJson, emptyObject, existingCatalog, before }
}

describe('provider connection conversion preflight', () => {
  it('reports counts without writing and keeps row versions and secrets intact on apply', () => {
    const f = legacyConversionFixture()
    try {
      const preflight = preflightProviderConnectionConversion(f.db)
      expect(preflight).toMatchObject({
        mode: 'preflight',
        connections: 3,
        rebuiltCatalogs: 2,
        defaults: 3,
        capabilityCleanups: 1,
        presets: 3,
        skipped: []
      })
      expect(dumpRow(f.db, f.brokenJson)).toEqual(f.before.brokenJson)

      const applied = applyProviderConnectionConversion(f.db)
      expect(applied).toEqual({ ...preflight, mode: 'apply' })
      const originals = [
        f.before.brokenJson['model'],
        f.before.emptyObject['model'],
        f.before.existingCatalog['model']
      ]
      for (const [index, id] of [f.brokenJson, f.emptyObject, f.existingCatalog].entries()) {
        const after = dumpRow(f.db, id)
        expect(after['row_version']).toBe(3)
        expect(after['updated_at']).toBe(100)
        expect(after['secret_ref']).toBe(SECRET_REF)
        expect(after['model']).toBe(originals[index])
      }
    } finally {
      f.db.close()
    }
  })
})

describe('provider connection conversion catalog rebuild', () => {
  it('writes rebuilt catalogs, cleaned capabilities and preset classification', () => {
    const f = legacyConversionFixture()
    try {
      applyProviderConnectionConversion(f.db)
      expect(parsedConfig(f.db, f.brokenJson)).toMatchObject({
        schemaVersion: 'provider-config/1',
        defaultModelId: 'broken-chat',
        modelsRefreshedAt: null,
        models: [expect.objectContaining({ id: 'broken-chat', kind: 'chat', adapter: 'openai-compatible' })]
      })
      const brokenCapabilities = JSON.parse(String(dumpRow(f.db, f.brokenJson)['capabilities_json'])) as {
        chat: Record<string, unknown>
      }
      expect(brokenCapabilities.chat).not.toHaveProperty('supportsStructuredOutputs')
      expect(brokenCapabilities.chat).not.toHaveProperty('supportsPromptCache')
      expect(brokenCapabilities.chat).not.toHaveProperty('supportsContextManagement')
      expect(dumpRow(f.db, f.brokenJson)['preset_id']).toBe('custom')

      expect(dumpRow(f.db, f.existingCatalog)['preset_id']).toBe('deepseek-chat')
      expect(parsedConfig(f.db, f.existingCatalog)).toMatchObject({
        defaultModelId: 'my-extra-model',
        modelsRefreshedAt: 111
      })
      const service = serviceFor(f.db)
      const catalogDto = service.get(f.existingCatalog)
      expect(catalogDto.presetId).toBe('deepseek-chat')
      expect(catalogDto.defaultModelId).toBe('my-extra-model')
      expect(catalogDto.models.map((model) => model.id)).toEqual(
        expect.arrayContaining(['deepseek-flash', 'my-extra-model'])
      )
      expect(service.get(f.emptyObject)).toMatchObject({
        presetId: 'custom',
        defaultModelId: 'object-chat',
        models: [expect.objectContaining({ id: 'object-chat' })]
      })
    } finally {
      f.db.close()
    }
  })
})

describe('provider connection conversion empty catalog', () => {
  it('keeps a valid empty catalog empty instead of rebuilding it from the legacy model field', () => {
    const { db } = createTestDatabase()
    try {
      const id = insertConnection(db, {
        id: 'conn_empty_catalog',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'stale-model',
        secretRef: SECRET_REF,
        configJson: JSON.stringify({
          schemaVersion: 'provider-config/1',
          models: [],
          modelsRefreshedAt: 123
        }),
        capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
      })
      const report = applyProviderConnectionConversion(db)
      expect(report).toMatchObject({
        mode: 'apply',
        connections: 1,
        rebuiltCatalogs: 0,
        defaults: 0,
        capabilityCleanups: 0,
        presets: 1,
        skipped: []
      })
      expect(parsedConfig(db, id)).toMatchObject({
        models: [],
        modelsRefreshedAt: 123,
        defaultModelId: null
      })
      const service = serviceFor(db)
      const dto = service.get(id)
      expect(dto.models).toEqual([])
      expect(dto.defaultModelId).toBeNull()
      expect(() => service.resolveModel(id, 'chat')).toThrow(
        expect.objectContaining({ code: 'PROVIDER_MODEL_NOT_AVAILABLE' })
      )
    } finally {
      db.close()
    }
  })
})

describe('provider connection conversion skipped rows', () => {
  it('reports rows whose model cannot be determined and never substitutes a default model', () => {
    const { db } = createTestDatabase()
    try {
      const missingModel = insertConnection(db, {
        id: 'conn_missing_model',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: null,
        secretRef: SECRET_REF,
        configJson: '{}',
        capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
      })
      const badCapabilities = insertConnection(db, {
        id: 'conn_bad_caps',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'model-x',
        secretRef: SECRET_REF,
        configJson: '{}',
        capabilitiesJson: '{broken'
      })
      const corruptCatalog = insertConnection(db, {
        id: 'conn_corrupt_catalog',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'model-y',
        secretRef: SECRET_REF,
        configJson: JSON.stringify({ schemaVersion: 'provider-config/1', models: 'broken' }),
        capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
      })
      const incompatible = insertConnection(db, {
        id: 'conn_incompatible',
        kind: 'image',
        adapter: 'seedream',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'model-z',
        secretRef: SECRET_REF,
        configJson: '{}',
        capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
      })
      const before = dumpRow(db, missingModel)

      const report = applyProviderConnectionConversion(db)
      expect(report.connections).toBe(0)
      expect(report.skipped).toHaveLength(4)
      expect(report.skipped).toEqual(
        expect.arrayContaining([
          { id: missingModel, reason: 'model_missing' },
          { id: badCapabilities, reason: 'capabilities_malformed' },
          { id: corruptCatalog, reason: 'catalog_invalid' },
          { id: incompatible, reason: 'model_profile_invalid' }
        ])
      )
      expect(dumpRow(db, missingModel)).toEqual(before)
      expect(String(dumpRow(db, corruptCatalog)['config_json'])).toContain('"broken"')
      const service = serviceFor(db)
      expect(() => service.resolveModel(missingModel, 'chat')).toThrow(
        expect.objectContaining({ code: 'SYS_INTERNAL' })
      )
      expect(() => service.resolveModel(corruptCatalog, 'chat')).toThrow(
        expect.objectContaining({ code: 'SYS_INTERNAL' })
      )
    } finally {
      db.close()
    }
  })
})

describe('provider connection conversion mock catalog', () => {
  it('derives a mock catalog from legacy single-model fields', () => {
    const { db } = createTestDatabase()
    try {
      const id = insertConnection(db, {
        id: 'conn_mock_image',
        kind: 'image',
        adapter: 'mock',
        baseUrl: null,
        model: null,
        configJson: '{}',
        capabilitiesJson: JSON.stringify(IMAGE_CAPABILITIES)
      })
      const report = applyProviderConnectionConversion(db)
      expect(report).toMatchObject({
        connections: 1,
        rebuiltCatalogs: 1,
        defaults: 1,
        presets: 0,
        skipped: []
      })
      expect(dumpRow(db, id)['preset_id']).toBeNull()
      expect(parsedConfig(db, id)).toMatchObject({
        defaultModelId: 'mock-image',
        models: [expect.objectContaining({ id: 'mock-image', kind: 'image', adapter: 'mock' })]
      })
      const selection = serviceFor(db).resolveModel(id, 'image')
      expect(selection).toMatchObject({ modelId: 'mock-image', adapter: 'mock' })
    } finally {
      db.close()
    }
  })
})

describe('provider connection conversion retired capability keys', () => {
  it('strips retired keys from both catalog and single-model capability fields', () => {
    const { db } = createTestDatabase()
    try {
      const id = insertConnection(db, {
        id: 'conn_retired_keys',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'catalog-chat',
        secretRef: SECRET_REF,
        configJson: JSON.stringify({
          schemaVersion: 'provider-config/1',
          models: [
            {
              id: 'catalog-chat',
              name: null,
              kind: 'chat',
              adapter: 'openai-compatible',
              capabilities: LEGACY_CHAT_CAPABILITIES
            }
          ],
          modelsRefreshedAt: 5
        }),
        capabilitiesJson: JSON.stringify(LEGACY_CHAT_CAPABILITIES)
      })
      const report = applyProviderConnectionConversion(db)
      expect(report).toMatchObject({
        connections: 1,
        rebuiltCatalogs: 0,
        defaults: 1,
        capabilityCleanups: 1,
        presets: 1,
        skipped: []
      })
      const row = dumpRow(db, id)
      expect(String(row['config_json'])).not.toContain('supportsStructuredOutputs')
      expect(String(row['config_json'])).not.toContain('supportsPromptCache')
      expect(String(row['config_json'])).not.toContain('supportsContextManagement')
      expect(String(row['capabilities_json'])).not.toContain('supportsPromptCache')
      expect(parsedConfig(db, id)).toMatchObject({
        modelsRefreshedAt: 5,
        defaultModelId: 'catalog-chat'
      })
      expect(serviceFor(db).resolveModel(id, 'chat')).toMatchObject({ modelId: 'catalog-chat' })
      const second = applyProviderConnectionConversion(db)
      expect(second).toMatchObject({
        connections: 0,
        rebuiltCatalogs: 0,
        defaults: 0,
        capabilityCleanups: 0,
        presets: 0,
        skipped: []
      })
    } finally {
      db.close()
    }
  })
})

describe('provider connection conversion preservation', () => {
  it('preserves custom connections, extra models and secret references', () => {
    const { db } = createTestDatabase()
    try {
      const custom = insertConnection(db, {
        id: 'conn_custom',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'extra-a',
        secretRef: SECRET_REF,
        configJson: JSON.stringify({
          schemaVersion: 'provider-config/1',
          models: [chatModel('extra-a'), chatModel('extra-b')],
          modelsRefreshedAt: 9
        }),
        capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES),
        presetId: 'custom'
      })
      const legacySingle = insertConnection(db, {
        id: 'conn_legacy_single',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'legacy-model',
        secretRef: SECRET_REF,
        configJson: '{}',
        capabilitiesJson: JSON.stringify(CHAT_CAPABILITIES)
      })
      const report = applyProviderConnectionConversion(db)
      expect(report.skipped).toEqual([])
      expect(dumpRow(db, custom)['preset_id']).toBe('custom')
      expect(dumpRow(db, custom)['secret_ref']).toBe(SECRET_REF)
      expect(dumpRow(db, legacySingle)['preset_id']).toBe('custom')
      expect(dumpRow(db, legacySingle)['secret_ref']).toBe(SECRET_REF)

      const service = serviceFor(db)
      expect(service.get(custom)).toMatchObject({ presetId: 'custom', defaultModelId: 'extra-a' })
      expect(service.get(custom).models.map((model) => model.id)).toEqual(['extra-a', 'extra-b'])
      const legacyDto = service.get(legacySingle)
      expect(legacyDto.presetId).toBe('custom')
      expect(legacyDto.models.map((model) => model.id)).toEqual(['legacy-model'])
      expect(legacyDto.defaultModelId).toBe('legacy-model')
    } finally {
      db.close()
    }
  })
})

describe('provider connection conversion idempotency', () => {
  it('does not rewrite converted rows on a second run', () => {
    const { db } = createTestDatabase()
    try {
      const id = insertConnection(db, {
        id: 'conn_once',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'once-chat',
        secretRef: SECRET_REF,
        configJson: '{}',
        capabilitiesJson: JSON.stringify(LEGACY_CHAT_CAPABILITIES)
      })
      const first = applyProviderConnectionConversion(db)
      expect(first.connections).toBe(1)
      expect(first.skipped).toEqual([])
      const afterFirst = dumpRow(db, id)

      const preflight = preflightProviderConnectionConversion(db)
      const second = applyProviderConnectionConversion(db)
      expect(preflight).toMatchObject({
        mode: 'preflight',
        connections: 0,
        rebuiltCatalogs: 0,
        defaults: 0,
        capabilityCleanups: 0,
        presets: 0,
        skipped: []
      })
      expect(second).toEqual({ ...preflight, mode: 'apply' })
      expect(dumpRow(db, id)).toEqual(afterFirst)
    } finally {
      db.close()
    }
  })
})

describe('provider connection conversion seedream preset', () => {
  it('keeps a seedream catalog edge intact for image-only catalogs', () => {
    const { db } = createTestDatabase()
    try {
      const id = insertConnection(db, {
        id: 'conn_seedream',
        kind: 'image',
        adapter: 'seedream',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-seedream-5-0-pro-260628',
        secretRef: SECRET_REF,
        configJson: '{}',
        capabilitiesJson: JSON.stringify(SEEDREAM_CAPABILITIES),
        presetId: 'volcengine-ark'
      })
      const report = applyProviderConnectionConversion(db)
      expect(report).toMatchObject({ connections: 1, rebuiltCatalogs: 1, presets: 0, skipped: [] })
      expect(dumpRow(db, id)['preset_id']).toBe('volcengine-ark')
      expect(serviceFor(db).resolveModel(id, 'image')).toMatchObject({
        modelId: 'doubao-seedream-5-0-pro-260628',
        adapter: 'seedream'
      })
    } finally {
      db.close()
    }
  })
})
