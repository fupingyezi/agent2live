import type Database from 'better-sqlite3'
import { newId } from '@agent2live/contracts'
import type { ModelType } from './models'

export interface BindingIds {
  memorySpaceId: string
  runtimeBindingId: string
}

export interface CreateRuntimeBindingInput {
  db: Database.Database
  petId: string
  modelType: ModelType
  modelId: string
  artifactId: string
  personaVersionId: string
  now: number
}

/** 每个 Pet 模型组合拥有独立记忆空间，绑定是该运行投影的唯一入口。 */
export function createRuntimeBinding(input: CreateRuntimeBindingInput): BindingIds {
  const memorySpaceId = newId('memorySpace')
  const runtimeBindingId = newId('runtimeBinding')
  input.db
    .prepare(
      `insert into memory_spaces
       (id, pet_id, model_artifact_id, model_type, model_id, namespace, created_at, row_version)
       values (?, ?, ?, ?, ?, 'character', ?, 1)`
    )
    .run(memorySpaceId, input.petId, input.artifactId, input.modelType, input.modelId, input.now)
  input.db
    .prepare(
      `insert into runtime_bindings
       (id, pet_id, model_artifact_id, model_type, model_id, persona_version_id, motion_map_json,
        provider_connection_id, memory_space_id, chat_mode, updated_at, row_version)
       values (?, ?, ?, ?, ?, ?, '{}', null, ?, 'direct', ?, 1)`
    )
    .run(
      runtimeBindingId,
      input.petId,
      input.artifactId,
      input.modelType,
      input.modelId,
      input.personaVersionId,
      memorySpaceId,
      input.now
    )
  return { memorySpaceId, runtimeBindingId }
}
