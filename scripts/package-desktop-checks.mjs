import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const BUNDLED_SKILL_ID = 'psd-layer-canvas-assistant'

export const BUNDLED_SKILL_VERSION = '1.9.0'

function fail(code, detail) {
  throw new Error(`${code}:${detail}`)
}

/**
 * 打包资源必须直接带有版本化 Skill 的清单、入口和全部声明文件；
 * 安装器在首次启动时再复制到数据目录，因此这里校验的是源布局而不是安装结果。
 */
export function assertBundledSkillFiles(skillsRoot) {
  const skillRoot = join(skillsRoot, BUNDLED_SKILL_ID)
  const manifestPath = join(skillRoot, 'manifest.json')
  if (!existsSync(manifestPath)) fail('PACKAGED_SKILL_MANIFEST_MISSING', manifestPath)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    fail('PACKAGED_SKILL_MANIFEST_INVALID', manifestPath)
  }
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    manifest.schemaVersion !== 'skill-manifest/1' ||
    manifest.id !== BUNDLED_SKILL_ID
  ) {
    fail('PACKAGED_SKILL_MANIFEST_INVALID', manifestPath)
  }
  if (manifest.version !== BUNDLED_SKILL_VERSION) {
    fail('PACKAGED_SKILL_VERSION_MISMATCH', String(manifest.version ?? 'missing'))
  }
  if (
    !['sandbox.append_script', 'sandbox.execute_script'].every(
      (id) => Array.isArray(manifest.allowedTools) && manifest.allowedTools.includes(id)
    )
  )
    fail('PACKAGED_SKILL_TOOLS_MISMATCH', manifest.id)
  const entry = ['instructions.md', 'SKILL.md'].find((name) => existsSync(join(skillRoot, name)))
  if (entry === undefined) fail('PACKAGED_SKILL_FILES_MISSING', 'instructions.md')
  const declared = [
    ...(Array.isArray(manifest.references) ? manifest.references : []),
    ...(Array.isArray(manifest.resources) ? manifest.resources : [])
  ]
  for (const relative of declared) {
    if (typeof relative !== 'string' || !existsSync(join(skillRoot, relative))) {
      fail('PACKAGED_SKILL_FILES_MISSING', String(relative))
    }
  }
  return skillRoot
}
