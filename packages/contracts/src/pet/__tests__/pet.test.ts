import { describe, expect, it } from 'vitest'
import { ERROR_REGISTRY } from '../../system/errors'
import { isId, newId } from '../../system/ids'
import {
  createPetFromImportInputSchema,
  createPetFromModelInputSchema,
  createPetInputSchema,
  petDtoSchema,
  petEligibleModelDtoSchema,
  petRuntimeDtoSchema,
  petWindowConfigSchema,
  updatePetInputSchema
} from '../pet'
import {
  commitPetLaunchInputSchema,
  failPetLaunchInputSchema,
  petLaunchDtoSchema,
  petModelUpdateStartResultSchema
} from '../launch'

describe('petWindowConfigSchema', () => {
  it('parses a strict pet window config and rejects unsafe values', () => {
    expect(
      petWindowConfigSchema.parse({
        x: 120,
        y: 240,
        displayId: 1,
        scale: 1,
        clickThrough: false
      })
    ).toEqual({
      x: 120,
      y: 240,
      displayId: 1,
      scale: 1,
      clickThrough: false
    })
    expect(() => petWindowConfigSchema.parse({ scale: 0.2 })).toThrow()
    expect(() => petWindowConfigSchema.parse({ extra: true })).toThrow()
    expect(() =>
      petWindowConfigSchema.parse({
        x: 120,
        y: 240,
        displayId: 1,
        scale: Number.NaN,
        clickThrough: false
      })
    ).toThrow()
  })
})

describe('pet DTO schemas', () => {
  const windowConfig = {
    x: 120,
    y: 240,
    displayId: 1,
    scale: 1,
    clickThrough: false
  }

  it('requires bounded identity, state, and timestamps for a persisted pet', () => {
    const pet = {
      id: newId('pet'),
      name: '紫苑',
      characterId: newId('character'),
      avatarAssetId: null,
      activeModelId: newId('modelArtifact'),
      window: windowConfig,
      enabled: false,
      lastStartedAt: null,
      rowVersion: 1,
      createdAt: 1,
      updatedAt: 1
    }

    expect(petDtoSchema.parse(pet)).toEqual(pet)
    expect(() => petDtoSchema.parse({ ...pet, name: ' ' })).toThrow()
    expect(() => petDtoSchema.parse({ ...pet, rowVersion: 0 })).toThrow()
    expect(() => petDtoSchema.parse({ ...pet, unexpected: true })).toThrow()
  })

  it('describes eligible models and runtime bindings', () => {
    const model = {
      modelId: newId('live2dProjectVersion'),
      characterId: newId('character'),
      characterName: '紫苑',
      title: 'Live2D 制作',
      artVersionNumber: 2,
      sourceKind: 'binder' as const,
      releasedAt: 1,
      previewAssetId: newId('asset'),
      available: true
    }
    const runtime = {
      petId: newId('pet'),
      artifactId: newId('modelArtifact'),
      artifactHash: 'a'.repeat(64),
      bindingId: newId('runtimeBinding'),
      personaVersionId: newId('personaVersion'),
      personaName: '紫苑',
      personaSummary: '冷静、简短，习惯先说明结论。',
      modelUrl: 'agent2live-model://models/bld-test/Haru.model3.json',
      window: windowConfig,
      motionMap: { tap: 'Tap' },
      modelError: null,
      updateAvailable: false
    }

    expect(petEligibleModelDtoSchema.parse(model)).toEqual(model)
    expect(petRuntimeDtoSchema.parse(runtime)).toEqual(runtime)
    expect(() => petEligibleModelDtoSchema.parse({ ...model, available: 'yes' })).toThrow()
    expect(() => petEligibleModelDtoSchema.parse({ ...model, buildId: newId('modelBuild') })).toThrow()
    expect(() => petRuntimeDtoSchema.parse({ ...runtime, modelError: { message: 'bad' } })).toThrow()
    expect(() => petRuntimeDtoSchema.parse({ ...runtime, updateAvailable: 'yes' })).toThrow()
  })
})

describe('pet mutation schemas', () => {
  it('accepts model and import creation inputs with optional display names', () => {
    expect(
      createPetFromModelInputSchema.parse({
        characterId: newId('character'),
        modelId: newId('live2dProjectVersion'),
        name: '紫苑'
      })
    ).toMatchObject({ name: '紫苑' })
    expect(
      createPetFromImportInputSchema.parse({
        importId: newId('petModelImport'),
        name: '白芷'
      })
    ).toMatchObject({ name: '白芷' })
    expect(() => createPetFromModelInputSchema.parse({ extra: true })).toThrow()
    expect(() =>
      createPetFromModelInputSchema.parse({
        characterId: newId('character'),
        buildId: newId('modelBuild')
      })
    ).toThrow()
    expect(
      createPetInputSchema.parse({
        source: 'live2d',
        characterId: newId('character'),
        modelId: newId('live2dProjectVersion')
      })
    ).toMatchObject({ source: 'live2d' })
    expect(
      createPetInputSchema.parse({
        source: 'import',
        importId: newId('petModelImport'),
        name: '白芷'
      })
    ).toMatchObject({ source: 'import' })
    expect(() => createPetInputSchema.parse({ source: 'unknown' })).toThrow()
    expect(() => updatePetInputSchema.parse({})).toThrow()
  })
})

describe('pet launch schemas', () => {
  it('requires an artifact proof and tracks launch lifecycle fields', () => {
    expect(
      commitPetLaunchInputSchema.parse({
        artifactHash: 'a'.repeat(64),
        idleReady: true
      })
    ).toEqual({ artifactHash: 'a'.repeat(64), idleReady: true })
    expect(() => commitPetLaunchInputSchema.parse({ artifactHash: 'short', idleReady: true })).toThrow()

    const launch = {
      id: newId('petLaunch'),
      petId: newId('pet'),
      artifactId: newId('modelArtifact'),
      bindingId: newId('runtimeBinding'),
      status: 'pending' as const,
      errorCode: null,
      expiresAt: 30_000,
      createdAt: 1,
      finishedAt: null
    }
    expect(petLaunchDtoSchema.parse(launch)).toEqual(launch)
    expect(failPetLaunchInputSchema.parse({ errorCode: 'LIVE2D_CORE_MISSING' })).toEqual({
      errorCode: 'LIVE2D_CORE_MISSING'
    })
  })

  it('describes direct-applied and launch-based model updates', () => {
    const pet = {
      id: newId('pet'),
      name: '紫苑',
      characterId: newId('character'),
      avatarAssetId: null,
      activeModelId: newId('modelArtifact'),
      window: petWindowConfigSchema.parse({ x: 0, y: 0, displayId: -1, scale: 1, clickThrough: false }),
      enabled: false,
      lastStartedAt: null,
      rowVersion: 1,
      createdAt: 1,
      updatedAt: 1
    }
    expect(petModelUpdateStartResultSchema.parse({ kind: 'applied', pet })).toEqual({
      kind: 'applied',
      pet
    })
    expect(
      petModelUpdateStartResultSchema.parse({
        kind: 'launch',
        launchId: newId('petLaunch'),
        expiresAt: 30_000
      })
    ).toMatchObject({ kind: 'launch' })
    expect(() =>
      petModelUpdateStartResultSchema.parse({ kind: 'unknown', launchId: newId('petLaunch') })
    ).toThrow()
  })
})

describe('pet IDs and errors', () => {
  it('registers stable pet ID prefixes and error codes', () => {
    for (const kind of [
      'pet',
      'personaVersion',
      'runtimeBinding',
      'petLaunch',
      'petModelImport',
      'memorySpace',
      'petMemory',
      'externalTask'
    ] as const) {
      expect(isId(kind, newId(kind))).toBe(true)
    }
    expect(ERROR_REGISTRY.PET_MODEL_NOT_READY.httpStatus).toBe(409)
    expect(ERROR_REGISTRY.PET_LAUNCH_EXPIRED.httpStatus).toBe(410)
    expect(ERROR_REGISTRY.PET_LAUNCH_CONFLICT.httpStatus).toBe(409)
    expect(ERROR_REGISTRY.PET_MODEL_IMPORT_INVALID.httpStatus).toBe(422)
  })
})
