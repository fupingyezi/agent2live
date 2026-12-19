import type { AgentDefinition } from '@agent2live/agent-runtime'

export interface PromptLintIssue {
  definitionId: string
  kind: 'duplicate_sentence'
  message: string
  sentences: [string, string]
}

function normalizedSentences(prompt: string): string[] {
  return prompt
    .split(/\n+/)
    .flatMap((line) => line.match(/[^.!?。！？]+[.!?。！？]?/gu) ?? [])
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter((sentence) => sentence.length > 0)
}

function duplicateMessage(left: string, right: string): string {
  return `prompt repeats a requirement: "${left.slice(0, 120)}"`
}

/** 只比较相邻句；跨段重复常是同一规则的适用范围不同，不能仅凭文本自动删除。 */
export function lintAgentPrompts(definitions: readonly AgentDefinition[]): PromptLintIssue[] {
  const issues: PromptLintIssue[] = []
  for (const definition of definitions) {
    if (definition.kind === 'pipeline') continue
    const sentences = normalizedSentences(definition.systemPrompt)
    for (let index = 1; index < sentences.length; index += 1) {
      const previous = sentences[index - 1]!
      const current = sentences[index]!
      const equal = previous === current
      const prefixed =
        previous.length >= 20 && current.length > previous.length && current.startsWith(previous)
      if (!equal && !prefixed) continue
      issues.push({
        definitionId: definition.id,
        kind: 'duplicate_sentence',
        message: duplicateMessage(previous, current),
        sentences: [previous, current]
      })
    }
  }
  return issues
}

export function formatPromptLintIssues(issues: readonly PromptLintIssue[]): string {
  return issues.map((issue) => `${issue.definitionId}: ${issue.message}`).join('\n')
}
