import { artworkAgentDefinitions } from './definitions/artwork'
import { agentDebugChatDefinition } from './definitions/agent-debug-chat'
import { live2dLayerDefinitions } from './definitions/live2d-layers'
import { live2dPreparationDefinitions } from './definitions/live2d-preparation'
import { live2dRigDefinitions } from './definitions/live2d-rig'
import { agentSessionCompactionDefinition } from './definitions/session-compaction'
import { formatPromptLintIssues, lintAgentPrompts } from './prompt-lint'

const definitions = [
  ...artworkAgentDefinitions,
  agentDebugChatDefinition,
  agentSessionCompactionDefinition,
  ...live2dPreparationDefinitions,
  ...live2dLayerDefinitions,
  ...live2dRigDefinitions
]

const issues = lintAgentPrompts(definitions)
if (issues.length > 0) {
  console.error(formatPromptLintIssues(issues))
  process.exitCode = 1
}
