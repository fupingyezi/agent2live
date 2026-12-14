/** Pet 对话 Agent 目录与领域注册。 */
export {
  PET_DIRECT_CHAT_ID,
  PET_MEMORY_EXTRACT_ID,
  PET_AGENT_DEFINITION_VERSION,
  petAgentDefinitions,
  petDirectChatContextSchema,
  petDirectChatDefinition,
  petDirectChatProjection
} from './agent-definitions'
export type { PetDirectChatContext } from './agent-definitions'
export { createPetHostDomain } from './agent-domain'
export type { PetHostDomainDeps } from './agent-domain'

/** Pet 生命周期与独立模型导入的持久化入口。 */
export { createRuntimeBinding } from './bindings'
export type { BindingIds, CreateRuntimeBindingInput } from './bindings'
export { compilePersonaSnapshot } from './persona'
export type { PersonaSnapshot } from './persona'
export { PetLaunchService } from './launches'
export type { PetLaunchProof, PetLaunchServiceDeps } from './launches'
export { PetService } from './pets'
export type { PetServiceDeps } from './pets'
export { PetModelImportService } from './model-import'
export type { PetModelImportResponse, PetModelImportServiceDeps } from './model-import'

/** Direct Chat 服务与运行创建服务。 */
export { PetChatService } from './chat'
export type { PetChatServiceDeps } from './chat'
export { buildPersonaPrompt } from './prompt'
export { PetMemoryService } from './memory'
export type { MemorySearchBudget, PetMemoryServiceDeps } from './memory'
export {
  createPetMemoryExtractJob,
  PET_MEMORY_EXTRACT_JOB_TYPE,
  PetMemoryExtractService,
  petMemoryExtractPayloadSchema
} from './memory-extract'
export type {
  PetMemoryExtractPayload,
  PetMemoryExtractResult,
  PetMemoryExtractServiceDeps
} from './memory-extract'
export { ExternalTaskService } from './tasks'
export type { ExternalTaskServiceDeps } from './tasks'

/** Pet HTTP 路由注册。 */
export { registerPetChatRoutes } from './routes/chat-runs'
export type { PetChatRouteDeps } from './routes/chat-runs'
export { registerPetModelImportRoutes } from './routes/model-imports'
export type { PetModelImportRouteDeps } from './routes/model-imports'
export { registerPetLaunchRoutes } from './routes/launches'
export type { PetLaunchRouteDeps } from './routes/launches'
export { registerPetMemoryRoutes } from './routes/memories'
export type { PetMemoryRouteDeps } from './routes/memories'
export { registerPetRoutes } from './routes/pets'
export type { PetRouteDeps } from './routes/pets'
export { registerPetTaskRoutes } from './routes/tasks'
export type { PetTaskRouteDeps } from './routes/tasks'
