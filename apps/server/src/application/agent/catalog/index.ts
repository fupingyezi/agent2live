import type { AgentDefinition } from '@agent2live/agent-runtime'
import type { AgentDomainRegistration } from '../../../platform/agent/contracts'
import { coreAgentDefinitions } from '../agent-definitions'

/**
 * 定义文件的唯一布局约定：
 * - 定义正文只叫 `agent-definitions.ts`，放在它所属的域里；域内还有功能区时放下沉一级
 *   （`domains/live2d/layers`、`domains/live2d/rig`、`domains/live2d/preparation`）。
 * - 每个文件导出且只导出一份清单 `<域或功能区>AgentDefinitions`。
 * - 聚合只有两处：域级 `agent-definitions.ts` 汇总功能区，本文件汇总核心与各域。
 * - 域注册文件 `agent-domain.ts` 只负责 scope、工具与快照，不再导出定义。
 * - 域内工具留在域里：模型能调的叫 `agent-tools.ts`，宿主流程自己用的按角色命名
 *   （如 `layers/import-tools.ts`）；多个助手共用的内置工具放在 `application/tools/`。
 * - 分区内共用的常量（scope 种类）放在域级 `scope.ts`，工具常量留在各自文件。
 */

export { assertValidAgentCatalog, formatAgentCatalogIssues, validateAgentCatalog } from './validate'
export type { AgentCatalogIssue, AgentCatalogIssueCode, AgentCatalogValidationInput } from './validate'
export { coreAgentDefinitions }

/**
 * 完整目录：核心定义在前，领域定义按注册顺序追加。
 * 同一 id@version 只能出现一次；重名意味着同一运行有两个真相，装配期即拒绝。
 */
export function collectAgentDefinitions(domains: readonly AgentDomainRegistration[]): AgentDefinition[] {
  const definitions: AgentDefinition[] = [...coreAgentDefinitions]
  const keys = new Set(definitions.map((definition) => `${definition.id}@${definition.version}`))
  for (const domain of domains) {
    for (const definition of domain.definitions) {
      const key = `${definition.id}@${definition.version}`
      if (keys.has(key)) throw new Error(`duplicate agent definition: ${key}`)
      keys.add(key)
      definitions.push(definition)
    }
  }
  return definitions
}
