import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** 以清单是否存在判断候选目录，避免把空目录当成有效 Skill 来源。 */
const MANIFEST_RELATIVE = join('psd-layer-canvas-assistant', 'manifest.json')

export interface BundledSkillsDirInput {
  packaged: boolean
  resourcesPath: string
  appPath: string
  dirname: string
  exists?: (path: string) => boolean
}

/**
 * 解析随包 Skill 源目录。打包态固定读取 server 资源；开发态从仓库根解析候选，
 * 找不到时返回 null，让 sidecar 跳过安装而不是指向不存在的路径。
 */
export function resolveBundledSkillsDir(input: BundledSkillsDirInput): string | null {
  if (input.packaged) return join(input.resourcesPath, 'server', 'skills')
  const exists = input.exists ?? existsSync
  const candidates = [
    join(input.appPath, '..', '..', 'skills'),
    join(input.appPath, '..', 'skills'),
    join(input.dirname, '..', '..', '..', '..', 'skills')
  ]
  return candidates.find((candidate) => exists(join(candidate, MANIFEST_RELATIVE))) ?? null
}
