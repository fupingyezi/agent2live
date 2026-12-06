import { live2dAgentDefinitions } from '../live2d/agent-domain'
import { artworkAgentDefinitions } from './definitions/artwork'
import { agentDebugChatDefinition } from './definitions/agent-debug-chat'
import { agentSessionCompactionDefinition } from './definitions/session-compaction'
import { formatPromptLintIssues, lintAgentPrompts } from './prompt-lint'

const definitions = [
  ...artworkAgentDefinitions,
  agentDebugChatDefinition,
  agentSessionCompactionDefinition,
  ...live2dAgentDefinitions
]

const issues = lintAgentPrompts(definitions)
if (issues.length > 0) {
  console.error(formatPromptLintIssues(issues))
  process.exitCode = 1
}
