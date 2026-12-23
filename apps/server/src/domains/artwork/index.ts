/** Artwork Agent 的定义、运行上下文投影与宿主注册。 */
export {
  ARTWORK_AGENT_DEFINITION_VERSION,
  ARTWORK_AGENT_SCOPE,
  ARTWORK_IMAGE_GENERATE_ID,
  ARTWORK_PROMPT_REVERSE_ID,
  ARTWORK_PROMPT_SUGGESTION_ID,
  ARTWORK_PROMPT_SYNC_ID,
  artworkAgentDefinitions
} from './agent/agent-definitions'
export { createArtworkHostDomain } from './agent/agent-domain'
export { ArtworkAgentService } from './agent/agent-service'
export { createArtworkImageGenerationTool } from './agent/agent-tools'

/** 立绘版本、生成任务与项目分支的持久化入口。 */
export { ArtVersionService } from './services/art-versions'
export { GenerationService } from './services/generations'
export { ForkService } from './services/forks'

/** 生成请求的 schema、参考图筛选与请求体构建。 */
export {
  archivedGenerationRequestSchema,
  buildGenerationRequest,
  generationRequestSchema,
  parseStoredGenerationRequest,
  planReferences,
  referencePlanSchema,
  type ArchivedGenerationRequest,
  type GenerationRequestView
} from './generation-request'

/** 旧 generationId 请求与原画来源的一次性转换。 */
export {
  applyGenerationConversion,
  preflightGenerationConversion,
  type ArtVersionHashMapping,
  type GenerationConversionReport,
  type GenerationConversionSkip,
  type GenerationConversionSkipReason,
  type GenerationRequestHashMapping
} from './services/generation-conversion'

/** Prompt Reverse 工作流：驱动 Prompt engine 与 Artwork Agent。 */
export { PromptReverseService } from './workflow/prompt-reverse'

/** Artwork 的 HTTP 路由注册。 */
export { registerArtVersionRoutes } from './routes/art-versions'
export { registerForkRoutes } from './routes/forks'
export { registerGenerationRoutes } from './routes/generations'
export { registerPromptReverseRoutes } from './routes/prompt-reverse'
