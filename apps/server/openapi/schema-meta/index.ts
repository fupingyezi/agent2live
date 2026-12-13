import { contentSchemaMeta } from './content'
import { extensionSchemaMeta } from './extensions'
import { generationSchemaMeta } from './generation'
import { live2dSchemaMeta } from './live2d'
import { petSchemaMeta } from './pet'
import { promptSchemaMeta } from './prompt'
import { runtimeSchemaMeta } from './runtime'
import { systemSchemaMeta } from './system'
import type { SchemaMeta } from './types'

function mergeSchemaMeta(...parts: Array<Record<string, SchemaMeta>>): Record<string, SchemaMeta> {
  const merged: Record<string, SchemaMeta> = {}
  for (const part of parts) {
    for (const [name, meta] of Object.entries(part)) {
      if (name in merged) throw new Error(`duplicate schema meta: ${name}`)
      merged[name] = meta
    }
  }
  return merged
}

/** 全部响应模型的中文元数据，按模型名索引；模型缺少元数据时生成管线直接报错。 */
export const schemaMeta = mergeSchemaMeta(
  systemSchemaMeta,
  contentSchemaMeta,
  promptSchemaMeta,
  generationSchemaMeta,
  live2dSchemaMeta,
  petSchemaMeta,
  runtimeSchemaMeta,
  extensionSchemaMeta
)

/** 将中文名、说明、样例与枚举取值说明注入生成的响应模型。 */
export { applySchemaMeta } from './apply'
