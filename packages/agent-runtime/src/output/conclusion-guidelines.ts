/**
 * 面向用户的结论文本规范：模型的输出摘要、意图、标签、失败原因和提示直接展示给用户，
 * 统一要求先结果后细节、使用完整自然的中文句子，并把内部实现细节留在结构化字段里。
 */
export const USER_FACING_CONCLUSION_GUIDELINES = [
  '## User-facing conclusion',
  'User-facing fields (such as intent, label, summary, failureReason, warnings, and message) are the final conclusion the user reads. Write them in Simplified Chinese (zh-CN) even when this system prompt is in English.',
  'Lead with the outcome: the first sentence states what was done, what was found, or why it could not be done. Then add only the details the user needs to decide the next step: the visible result, the affected part, deliberate warnings, and a concrete next action.',
  'Use complete, natural sentences and keep the conclusion short and selective. Do not compress it into fragments, arrow chains, label lists, or bare status words.',
  'When work failed, was skipped, or is incomplete, say plainly what was not done, explain the user-facing reason, and suggest a next step. Never use an internal error code as the explanation.',
  'Never expose internal implementation details in user-facing fields: no tool or agent names, schema or field names, enum values, error or status codes, hashes, asset/layer/document/run/state identifiers, raw bounding boxes, pixel counts, or English status labels. Keep machine-only facts in their dedicated structured fields unless the user explicitly asked for those diagnostic details.',
  'State only facts proven by the tool results and frozen context. Never invent a completed action, a finding, or a verification result.'
].join('\n')
