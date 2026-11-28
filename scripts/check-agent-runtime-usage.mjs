#!/usr/bin/env node
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCAN_ROOT = 'apps/server/src'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

// Files allowed to name ProviderRegistry directly: the registry, its probes and
// diagnostics, the harness gateway, the composition root, and the services that
// still call providers themselves. The adapter and sweep tests only type a
// mocked registry.
const ALLOWLIST = new Set([
  'services/provider-registry.ts',
  'services/provider-probes.ts',
  'services/provider-diagnostics.ts',
  'agent/gateway-provider.ts',
  'services/container.ts',
  'services/prompt-suggestions.ts',
  'services/prompt-sync.ts',
  'services/generations.ts',
  'agent/adapter.test.ts',
  'agent/sweep.test.ts'
])

const PATTERN = /from\s+['"][^'"]*services\/provider-registry['"]|ProviderRegistry/

// Allowlist keys are relative to the scan root, so strip that prefix from
// repo-relative paths. Paths outside the scan root keep their prefix and never
// match an entry.
function scanRelativePath(file) {
  const normalized = file.replaceAll('\\', '/')
  const prefix = `${SCAN_ROOT}/`
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized
}

export function scanSource(file, source) {
  if (ALLOWLIST.has(scanRelativePath(file))) return []
  const violations = []
  source.split('\n').forEach((line, index) => {
    if (PATTERN.test(line)) violations.push({ file, line: index + 1, text: line.trim() })
  })
  return violations
}

// An allowlist entry is stale when the scanned tree no longer contains the file
// it names, so renames and deletions cannot leave silent permissions behind.
export function findStaleAllowlist(scannedFiles, allowlist = ALLOWLIST) {
  const present = new Set(scannedFiles.map(scanRelativePath))
  return [...allowlist].filter((entry) => !present.has(entry))
}

function walk(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) walk(full, files)
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full)
  }
  return files
}

// Compare physical paths so a symlinked checkout cannot turn the gate into a no-op.
function isDirectRun() {
  const invoked = process.argv[1]
  if (invoked === undefined) return false
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

function runCli() {
  const files = walk(join(REPO_ROOT, SCAN_ROOT)).sort()
  const repoFiles = files.map((file) => relative(REPO_ROOT, file).replaceAll('\\', '/'))
  const violations = files.flatMap((file, index) => scanSource(repoFiles[index], readFileSync(file, 'utf8')))
  const staleEntries = findStaleAllowlist(repoFiles)
  let failed = false

  if (staleEntries.length > 0) {
    for (const entry of staleEntries) {
      console.error(`过期白名单条目：${SCAN_ROOT}/${entry}（文件不存在或未纳入扫描）`)
    }
    console.error(`\n共 ${staleEntries.length} 个过期白名单条目，请删除不再需要的条目。`)
    failed = true
  }

  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`${violation.file}:${violation.line} 直接引用 ProviderRegistry：${violation.text}`)
    }
    console.error(
      `\n共 ${violations.length} 处违规。业务代码只能通过 @agent2live/agent-runtime 的 AgentDefinition 调用模型。`
    )
    failed = true
  }

  if (failed) process.exitCode = 1
  else console.log('Agent runtime usage gate passed')
}

if (isDirectRun()) runCli()
