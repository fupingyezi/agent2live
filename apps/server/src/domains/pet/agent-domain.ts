import type Database from 'better-sqlite3'
import { PET_CHAT_SCOPE_KIND } from '@agent2live/contracts'
import type { AgentDomainRegistration } from '../../platform/agent/contracts'
export type { AgentDomainRegistration } from '../../platform/agent/contracts'
import { AppError } from '../../platform/errors'
import { petAgentDefinitions } from './agent-definitions'
import type { PetService } from './pets'
import type { AgentHarness } from '@agent2live/agent-runtime'
import { createPetMemoryTools } from './agent-tools'
import type { PetMemoryService } from './memory'

interface BindingSnapshotRow {
  id: string
  persona_version_id: string
  prompt_hash: string
  memory_space_id: string
}

/** pet scope 的绑定基底：当前 binding 必须仍指向创建运行时的 persona 与记忆空间。 */
function currentBinding(db: Database.Database, petId: string): BindingSnapshotRow | null {
  const row = db
    .prepare(
      `select b.id as id, b.persona_version_id as persona_version_id,
              p.prompt_hash as prompt_hash, b.memory_space_id as memory_space_id
       from runtime_bindings b
       join persona_versions p on p.id = b.persona_version_id
       join pets pet on pet.id=b.pet_id and pet.model_id=b.model_id and pet.model_type=b.model_type
       join memory_spaces ms on ms.id = b.memory_space_id and ms.pet_id = b.pet_id
           and ms.model_id = b.model_id and ms.model_type = b.model_type
         where b.pet_id = ?
       order by b.updated_at desc, b.id desc
       limit 1`
    )
    .get(petId) as BindingSnapshotRow | undefined
  return row ?? null
}

function invalid(reason: string): AppError {
  return new AppError('REQUEST_INVALID', { reason: reason.slice(0, 200) })
}

export interface PetHostDomainDeps {
  db: Database.Database
  pets: PetService
  memories?: PetMemoryService
  getSession?: AgentHarness['getSession']
}

function memoryTools(deps: PetHostDomainDeps) {
  const { db } = deps
  return deps.memories && deps.getSession
    ? createPetMemoryTools(deps.memories, deps.getSession, (snapshot) => {
        const binding = currentBinding(db, snapshot.petId)
        return (
          deps.pets.get(snapshot.petId).enabled &&
          binding?.id === snapshot.runtimeBindingId &&
          binding.memory_space_id === snapshot.memorySpaceId &&
          binding.persona_version_id === snapshot.personaVersionId &&
          binding.prompt_hash === snapshot.personaPromptHash
        )
      })
    : []
}

/**
 * 桌宠领域：scope 是单个 Pet，绑定快照固定同一 persona 版本与记忆空间。
 * 上下文中的 binding/persona/space id 由服务端在 resolveSnapshot 时核对，模型无法自带漂移。
 */
export function createPetHostDomain(deps: PetHostDomainDeps): AgentDomainRegistration {
  const { db } = deps

  return {
    scopeKind: PET_CHAT_SCOPE_KIND,
    definitions: petAgentDefinitions,
    tools: memoryTools(deps),
    extractUserMessage(context) {
      const message = context.message
      return typeof message === 'string' && message.trim().length > 0 ? message : null
    },
    async resolveSnapshot(scopeId, context) {
      deps.pets.get(scopeId)
      const binding = currentBinding(db, scopeId)
      if (binding === null) throw invalid('pet has no runtime binding')

      const runtimeBindingId = context.runtimeBindingId
      const personaVersionId = context.personaVersionId
      const memorySpaceId = context.memorySpaceId
      if (typeof runtimeBindingId !== 'string' || runtimeBindingId !== binding.id) {
        throw invalid('pet chat runtime binding does not match the active binding')
      }
      if (typeof personaVersionId !== 'string' || personaVersionId !== binding.persona_version_id) {
        throw invalid('pet chat persona version does not match the active binding')
      }
      if (context.personaPromptHash !== binding.prompt_hash) {
        throw invalid('pet chat persona prompt hash does not match the active binding')
      }
      if (typeof memorySpaceId !== 'string' || memorySpaceId !== binding.memory_space_id) {
        throw invalid('pet chat memory space does not match the active binding')
      }

      const snapshot = structuredClone(context)
      return {
        snapshot,
        baseHashes: {
          [`pet.binding.${scopeId}`]: binding.prompt_hash
        }
      }
    },
    async verifyBase(scopeId, recorded) {
      const changed: string[] = []
      const binding = currentBinding(db, scopeId)
      const currentHash = binding?.prompt_hash ?? null
      for (const [key, hash] of Object.entries(recorded)) {
        if (key !== `pet.binding.${scopeId}` || currentHash === null || hash !== currentHash) {
          changed.push(key)
        }
      }
      return changed
    }
  }
}
