#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { compareViolations, isDirectRun } from './code-style-shared.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SERVER_DOMAINS = 'apps/server/src/domains/'
const NUL = String.fromCharCode(0)

// 仓库级横向目录会把同一领域的端点和业务分开放置；live2d 曾是第二个平铺领域目录。
const FORBIDDEN_SERVER_DIRECTORIES = new Map([
  ['apps/server/src/routes/', 'server-routes-directory'],
  ['apps/server/src/services/', 'server-services-directory'],
  ['apps/server/src/live2d/', 'server-live2d-directory']
])

// 测试根目录只保留 helpers 与 fixtures；直接放在根部的测试无法从路径判断归属领域。
const TESTS_ROOT_FILE = /^apps\/server\/tests\/[^/]+\.test\.tsx?$/

// 契约源码根只保留再导出入口，各协议模块按领域目录归档。
const CONTRACTS_ROOT_FILE = /^packages\/contracts\/src\/([^/]+)$/

function normalizePath(path) {
  return path.replaceAll('\\', '/').replace(/^\.\//, '')
}

function domainsWithFiles(paths) {
  const domains = new Set()
  for (const path of paths) {
    if (!path.startsWith(SERVER_DOMAINS)) continue
    const [name, ...rest] = path.slice(SERVER_DOMAINS.length).split('/')
    if (name && rest.length > 0) domains.add(name)
  }
  return domains
}

export function scanRepositoryStructure(files) {
  const paths = new Set(files.map((file) => normalizePath(file.path)))
  const violations = []

  for (const path of paths) {
    for (const [directory, rule] of FORBIDDEN_SERVER_DIRECTORIES) {
      if (path.startsWith(directory)) violations.push({ path, rule })
    }
    if (TESTS_ROOT_FILE.test(path)) {
      violations.push({ path, rule: 'tests-root-test-file' })
    }
    const contract = CONTRACTS_ROOT_FILE.exec(path)
    if (contract !== null && contract[1] !== 'index.ts') {
      violations.push({ path, rule: 'contracts-flat-file' })
    }
  }

  // 每个领域都要有稳定的公共入口，入口本身只做再导出。
  for (const domain of domainsWithFiles(paths)) {
    const index = `${SERVER_DOMAINS}${domain}/index.ts`
    if (!paths.has(index)) violations.push({ path: index, rule: 'domain-index-missing' })
  }

  return violations.sort(compareViolations)
}

function trackedFiles() {
  const output = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' })
  return output
    .split(NUL)
    .filter(Boolean)
    .map((path) => ({ path, content: '' }))
}

export function main() {
  let files
  try {
    files = trackedFiles()
  } catch (error) {
    console.error(`无法读取 git 跟踪的文件：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }

  const violations = scanRepositoryStructure(files)
  if (violations.length === 0) {
    console.log('Repository structure check passed')
    return
  }

  for (const violation of violations) {
    console.error(`${violation.path} ${violation.rule}`)
  }
  console.error(`共 ${violations.length} 处 repository structure 违规。`)
  process.exitCode = 1
}

if (isDirectRun(import.meta.url)) main()
