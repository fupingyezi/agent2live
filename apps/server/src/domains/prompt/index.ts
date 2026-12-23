/** Prompt 规范的编译、内容哈希与全文归一。 */
export { compilePrompt, specContentHash, specCoreOf } from './engine/compile'
export { normalizeText } from './engine/normalize'
export { deriveFullPrompt } from './engine/full-prompt'

/** 角色设定投影为提示词块，并校验投影完整性。 */
export {
  assertBriefProjection,
  briefToContextText,
  mergeBriefProjection,
  projectBriefToPromptBlocks
} from './engine/brief-projection'

/** 反向生成、建议与同步的模型输出解析和操作应用。 */
export {
  REVERSE_SYSTEM_PROMPT,
  buildReverseState,
  mergeReverseBlocks,
  reverseContentHash,
  reverseMockProtocolMarker
} from './engine/reverse'
export {
  PROMPT_SUGGESTION_SYSTEM_PROMPT,
  buildSuggestionPrompt,
  parseSuggestionOutput,
  validateSuggestionOutput
} from './engine/suggestion'
export { PROMPT_SYNC_SYSTEM_PROMPT, applyPromptSyncOutput, buildPromptSyncMessages } from './engine/sync'
export { applyPromptOperations } from './engine/apply-operations'

/** 草稿、输入、提交、版本与 AI 结果的持久化入口。 */
export { PromptDraftService, type PromptDraftDto } from './services/prompt-drafts'
export { PromptInputService } from './services/prompt-inputs'
export { PromptSubmissionRepository, type PromptInputSubmissionDto } from './services/prompt-submissions'
export { PromptSuggestionService } from './services/prompt-suggestions'
export { PromptSyncService } from './services/prompt-sync'
export { PromptVersionService, readPromptReferences, writePromptReferences } from './services/prompt-versions'

/** 旧版本与草稿缺少正文时的一次性派生补全。 */
export {
  applyPromptConversion,
  preflightPromptConversion,
  type PromptConversionReport,
  type PromptConversionSkip,
  type PromptConversionSkipReason
} from './services/prompt-conversion'

/** Prompt 的 HTTP 路由注册。 */
export { registerPromptRoutes } from './routes/prompt'
export { registerPromptSuggestionRoutes } from './routes/prompt-suggestions'
export { registerPromptSyncRoutes } from './routes/prompt-sync'
