import { describe, expect, it } from 'vitest'
import {
  externalTaskDtoSchema,
  externalTaskSourceDtoSchema,
  externalTaskSourceHealthSchema,
  hookRuntimeDescriptorFileSchema,
  hookSignalSchema,
  patchExternalTaskSourceInputSchema
} from '../task-monitor'

const signal = {
  version: 2 as const,
  source: 'claude' as const,
  installationId: 'ins_01h00000000000000000000000',
  deliveryId: '11111111-2222-3333-4444-555555555555',
  sessionKey: '8eea9077-ec47-4b2b-b2da-887d39d54e06',
  turnKey: 'prompt_01h00000000000000000000000',
  toolUseKey: 'call_00_ET_Tfs3zy9CzbMsLjHw9vNi4581',
  kind: 'toolStart' as const,
  observedAt: 1_700_000_000_000,
  projectLabel: 'agent2live',
  activity: 'edit' as const
}

describe('hookSignalSchema', () => {
  it('accepts a strict versioned signal with optional correlation keys', () => {
    expect(hookSignalSchema.parse(signal)).toEqual(signal)
    const minimal = {
      version: 2,
      source: 'codex',
      installationId: 'ins_codex',
      deliveryId: 'delivery_1',
      sessionKey: 'thread_1',
      kind: 'stop',
      observedAt: 1,
      projectLabel: 'agent2live',
      activity: null
    }
    expect(hookSignalSchema.parse(minimal)).toEqual(minimal)
  })

  it('rejects unknown fields, wrong versions and unbounded identifiers', () => {
    expect(() => hookSignalSchema.parse({ ...signal, prompt: 'secret' })).toThrow()
    expect(() => hookSignalSchema.parse({ ...signal, version: 1 })).toThrow()
    expect(() => hookSignalSchema.parse({ ...signal, sessionKey: 'x'.repeat(129) })).toThrow()
    expect(() => hookSignalSchema.parse({ ...signal, sessionKey: 'bad id' })).toThrow()
    expect(() => hookSignalSchema.parse({ ...signal, kind: 'unknown' })).toThrow()
    expect(() => hookSignalSchema.parse({ ...signal, projectLabel: 'bad\u0000name' })).toThrow()
    expect(() => hookSignalSchema.parse({ ...signal, activity: 'delete' })).toThrow()
  })
})

describe('external task source schemas', () => {
  it('requires an installation id when a source is installed', () => {
    const base = { enabled: true, reasonCode: null }
    expect(
      patchExternalTaskSourceInputSchema.parse({
        ...base,
        installationId: 'ins_1',
        configState: 'installed'
      })
    ).toEqual({ ...base, installationId: 'ins_1', configState: 'installed' })
    expect(() =>
      patchExternalTaskSourceInputSchema.parse({ ...base, installationId: null, configState: 'installed' })
    ).toThrow()
    expect(() =>
      patchExternalTaskSourceInputSchema.parse({
        ...base,
        installationId: 'ins_1',
        configState: 'pending_trust',
        available: true
      })
    ).toThrow()
  })

  it('validates the combined source dto and health shape', () => {
    const dto = {
      source: 'codex',
      enabled: true,
      installationId: 'ins_1',
      configState: 'installed',
      reasonCode: null,
      status: 'active',
      available: true,
      lastSyncAt: 100,
      rowVersion: 2,
      updatedAt: 100
    }
    expect(externalTaskSourceDtoSchema.parse(dto)).toEqual(dto)
    expect(() => externalTaskSourceDtoSchema.parse({ ...dto, status: 'unknown' })).toThrow()
    expect(
      externalTaskSourceHealthSchema.parse({
        source: 'claude',
        status: 'pending_trust',
        available: false,
        reasonCode: 'HOOK_TRUST_REQUIRED',
        lastSyncAt: null
      })
    ).toMatchObject({ status: 'pending_trust', available: false })
  })
})

describe('hookRuntimeDescriptorFileSchema', () => {
  it('allows only loopback http endpoints and credentialed sources', () => {
    const descriptor = {
      schemaVersion: 'hook-runtime/1',
      baseUrl: 'http://127.0.0.1:43123',
      sources: {
        claude: { installationId: 'ins_1', credential: 'c'.repeat(32) }
      }
    }
    expect(hookRuntimeDescriptorFileSchema.parse(descriptor)).toEqual(descriptor)
    expect(() =>
      hookRuntimeDescriptorFileSchema.parse({ ...descriptor, baseUrl: 'http://localhost:43123' })
    ).toThrow()
    expect(() =>
      hookRuntimeDescriptorFileSchema.parse({ ...descriptor, baseUrl: 'https://127.0.0.1:43123' })
    ).toThrow()
    expect(() =>
      hookRuntimeDescriptorFileSchema.parse({ ...descriptor, schemaVersion: 'hook-runtime/2' })
    ).toThrow()
  })
})

describe('externalTaskDtoSchema', () => {
  it('requires the remaining expiry time alongside projection fields', () => {
    const dto = {
      id: 'extt_1',
      source: 'claude',
      externalRunId: 'run_1',
      eventId: 'event_1',
      projectLabel: 'agent2live',
      activityLabel: '编辑文件',
      status: 'working',
      startedAt: 1,
      updatedAt: 2,
      durationMs: 1,
      completedAt: null,
      expiresInMs: 299_000,
      rowVersion: 1
    }
    expect(externalTaskDtoSchema.parse(dto)).toEqual(dto)
    const { expiresInMs: _expiresInMs, ...missing } = dto
    expect(() => externalTaskDtoSchema.parse(missing)).toThrow()
  })
})
