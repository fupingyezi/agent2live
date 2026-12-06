import { live2dAgentDefinitions } from '../live2d/agent-definitions'
import { artworkAgentDefinitions } from '../artwork/agent-definitions'
import { agentDebugChatDefinition, agentSessionCompactionDefinition } from './agent-definitions'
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
