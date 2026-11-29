import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

interface PackagedSkillChecks {
  assertBundledSkillFiles(skillsRoot: string): void
}

const checks = (await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'package-desktop-checks.mjs')).href
)) as PackagedSkillChecks

const skillId = 'psd-layer-canvas-assistant'
const version = '1.0.0'
const repoSkills = join(process.cwd(), 'skills')
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function copyRepoSkill(): string {
  const root = tempRoot('packaged-skills-')
  cpSync(join(repoSkills, skillId), join(root, skillId), { recursive: true })
  return root
}

function manifestOf(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(repoSkills, skillId, 'manifest.json'), 'utf8')) as Record<
    string,
    unknown
  >
}

function writeManifest(root: string, manifest: Record<string, unknown>): void {
  writeFileSync(join(root, skillId, 'manifest.json'), JSON.stringify(manifest))
}

describe('packaged bundled skill checks', () => {
  it('accepts the repository skill layout used for packaging', () => {
    expect(() => checks.assertBundledSkillFiles(repoSkills)).not.toThrow()
  })

  it('fails when the manifest is absent from packaged resources', () => {
    const root = tempRoot('packaged-skills-')
    mkdirSync(join(root, skillId), { recursive: true })
    expect(() => checks.assertBundledSkillFiles(root)).toThrow(/PACKAGED_SKILL_MANIFEST_MISSING/)
  })

  it('fails when the packaged version is not the expected version', () => {
    const root = copyRepoSkill()
    writeManifest(root, { ...manifestOf(), version: '0.9.0' })
    expect(() => checks.assertBundledSkillFiles(root)).toThrow(/PACKAGED_SKILL_VERSION_MISMATCH/)
  })

  it('fails when declared instruction or reference files are missing', () => {
    const root = copyRepoSkill()
    rmSync(join(root, skillId, 'SKILL.md'))
    expect(() => checks.assertBundledSkillFiles(root)).toThrow(/PACKAGED_SKILL_FILES_MISSING/)
  })

  it('accepts an installed instructions file in place of the skill entry file', () => {
    const root = copyRepoSkill()
    cpSync(join(root, skillId, 'SKILL.md'), join(root, skillId, 'instructions.md'))
    rmSync(join(root, skillId, 'SKILL.md'))
    expect(() => checks.assertBundledSkillFiles(root)).not.toThrow()
  })

  it('maps the staged skills directory into the packaged server resources', () => {
    const desktopPackage = JSON.parse(
      readFileSync(join(process.cwd(), 'apps', 'desktop', 'package.json'), 'utf8')
    ) as { build: { extraResources: Array<{ from: string; to: string }> } }
    expect(desktopPackage.build.extraResources).toContainEqual({
      from: '.packaged-server/skills',
      to: 'server/skills'
    })
  })
})
