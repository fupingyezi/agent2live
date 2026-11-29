#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertBundledSkillFiles,
  BUNDLED_SKILL_ID,
  BUNDLED_SKILL_VERSION
} from './package-desktop-checks.mjs'

export const PHASE2_SCHEMA_VERSION = 'phase2-gate/1'

export const PHASE2_EVIDENCE_DIR = 'docs/plans/evidence/phase2'

export const PHASE2_EVIDENCE_PATH = `${PHASE2_EVIDENCE_DIR}/gate.json`

export const GOLDEN_MODEL_ENV = 'AGENT2LIVE_GOLDEN_MODEL_DIR'

export const E2E_SPEC = 'e2e/live2d-workbench.spec.ts'

export const CUBISM_CORE_PATH = 'apps/desktop/src/renderer/public/live2d/live2dcubismcore.min.js'

export const E2E_BUILD_ARTIFACTS = Object.freeze([
  'apps/desktop/out/main/index.js',
  'apps/server/dist/index.cjs'
])

// 默认链路只由工作台 E2E 及其种子助手声明交付边界，因此只扫描这两份证据源。
export const EVIDENCE_FILES = Object.freeze([E2E_SPEC, 'e2e/helpers/live2d.ts'])

// 旧版本表一旦在源码或迁移里重新出现，就说明数据模型被写回了已删除的语义。
export const LEGACY_SOURCE_ROOTS = Object.freeze([
  'apps/server/src',
  'apps/server/migrations',
  'packages/contracts/src',
  'apps/desktop/src'
])

export const CLAIM_RULES = Object.freeze([
  Object.freeze({
    id: 'handed-off-claim',
    scope: 'evidence',
    pattern: /\bhanded_off\b|\bhandedOff\b/
  }),
  Object.freeze({
    id: 'pet-loaded-claim',
    scope: 'evidence',
    pattern: /\bpet[_ -]?loaded\b/i
  }),
  Object.freeze({
    id: 'legacy-layer-spec-version',
    scope: 'source',
    pattern: /\bLayerSpecVersion\b|\blayer_spec_versions?\b/
  }),
  Object.freeze({
    id: 'legacy-rig-plan-version',
    scope: 'source',
    pattern: /\bRigPlanVersion\b|\brig_plan_versions?\b/
  })
])

const STATUS_RANK = Object.freeze({ pass: 0, blocked: 1, fail: 2 })

const TAIL_LINES = 80

const TAIL_CHARS = 8000

const MAX_BUFFER = 32 * 1024 * 1024

function check(id, args, kind = 'command') {
  return Object.freeze({
    id,
    args: Object.freeze(args),
    kind,
    command: `pnpm ${args.join(' ')}`
  })
}

export const PHASE2_CHECKS = Object.freeze([
  check('format', ['format:check']),
  check('code-style', ['check:code-style']),
  check('typecheck', ['typecheck']),
  check('unit-tests', ['test']),
  // pnpm 会把 `--` 原样传给 Playwright，Playwright 随后忽略其后的文件过滤并跑整套；
  // 直接追加 spec 才是“只跑该文件”的语义。
  check('live2d-workbench-e2e', ['test:e2e', E2E_SPEC, '--reporter=list,json'], 'e2e'),
  check('module-boundaries', ['check:module-boundaries']),
  check('token-lint', ['token:lint']),
  check('no-prohibited-assets', ['check:no-prohibited']),
  check('plans-ignored', ['check:plans-ignored']),
  check('agent-runtime', ['check:agent-runtime']),
  check('pack-desktop', ['pack:desktop'], 'pack')
])

function worstStatus(left, right) {
  return STATUS_RANK[right] > STATUS_RANK[left] ? right : left
}

function exitCodeFor(status) {
  if (status === 'pass') return 0
  if (status === 'fail') return 1
  return 2
}

export function sanitizeOutputTail(text, options = {}) {
  const root = options.root ?? process.cwd()
  const home = options.home ?? homedir()
  let value = String(text ?? '')
  if (root.length > 1) value = value.split(root).join('<repo>')
  if (home.length > 1 && home !== root) value = value.split(home).join('~')
  value = value.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer <redacted>')
  value = value.replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, '$1<redacted>')
  value = value.replace(/(\/Users\/)[^/\s]+/g, '$1<user>')
  value = value.replace(/(\/home\/)[^/\s]+/g, '$1<user>')
  const maxLines = options.maxLines ?? TAIL_LINES
  const maxChars = options.maxChars ?? TAIL_CHARS
  const tail = value.split(/\r?\n/).slice(-maxLines).join('\n')
  return tail.length > maxChars ? tail.slice(-maxChars) : tail
}

export function classifyE2ECheck({ exitCode, stats, tail }) {
  // 退出码非零是确凿失败；只有无法证明测试真的执行时才降级为 blocked。
  if (exitCode !== 0) return { status: 'fail', reason: 'E2E_FAILED' }
  if (!stats || !Number.isInteger(stats.expected) || !Number.isInteger(stats.unexpected)) {
    return { status: 'blocked', reason: 'E2E_STATS_MISSING' }
  }
  if (stats.unexpected > 0 || (Number.isInteger(stats.flaky) && stats.flaky > 0)) {
    return { status: 'fail', reason: 'E2E_UNEXPECTED_RESULT' }
  }
  if (Number.isInteger(stats.skipped) && stats.skipped > 0) {
    return { status: 'blocked', reason: 'E2E_SKIPPED' }
  }
  if (stats.expected < 1) return { status: 'blocked', reason: 'E2E_NO_TESTS' }
  if (typeof tail === 'string' && tail.includes(`${GOLDEN_MODEL_ENV} is not set`)) {
    return { status: 'blocked', reason: 'GOLDEN_MODEL_DIR_MISSING' }
  }
  return { status: 'pass', reason: null }
}

function walkFiles(directory, predicate, found = []) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const file = join(directory, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) walkFiles(file, predicate, found)
    else if (entry.isFile() && predicate(file)) found.push(file)
  }
  return found
}

export function inspectE2EPrerequisites({ root, env = process.env }) {
  if (!existsSync(join(root, CUBISM_CORE_PATH))) {
    return {
      ok: false,
      code: 'CUBISM_CORE_MISSING',
      message: `Cubism Core is missing at ${CUBISM_CORE_PATH}`
    }
  }
  for (const artifact of E2E_BUILD_ARTIFACTS) {
    if (!existsSync(join(root, artifact))) {
      return {
        ok: false,
        code: 'E2E_BUILD_MISSING',
        message: `${artifact} is missing; build before running the gate`
      }
    }
  }
  const raw = env[GOLDEN_MODEL_ENV]?.trim() ?? ''
  if (raw === '') {
    return {
      ok: false,
      code: 'GOLDEN_MODEL_DIR_MISSING',
      message: `${GOLDEN_MODEL_ENV} is not set; the E2E golden model is a required fixture`
    }
  }
  const directory = isAbsolute(raw) ? raw : resolve(root, raw)
  const stat = statSync(directory, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isDirectory()) {
    return {
      ok: false,
      code: 'GOLDEN_MODEL_DIR_INVALID',
      message: `${GOLDEN_MODEL_ENV} does not point at a directory`
    }
  }
  const model3 = walkFiles(directory, (file) => file.toLowerCase().endsWith('.model3.json'))
  if (model3.length !== 1) {
    return {
      ok: false,
      code: 'GOLDEN_MODEL_DIR_INVALID',
      message: `${GOLDEN_MODEL_ENV} must contain exactly one .model3.json`
    }
  }
  const moc3 = walkFiles(directory, (file) => file.toLowerCase().endsWith('.moc3'))
  if (moc3.length === 0) {
    return {
      ok: false,
      code: 'GOLDEN_MODEL_DIR_INVALID',
      message: `${GOLDEN_MODEL_ENV} must contain a .moc3`
    }
  }
  return { ok: true, code: null, message: null }
}

export function scanClaimSources(sources, rules = CLAIM_RULES) {
  const findings = []
  for (const source of sources) {
    const file = String(source.file ?? '').replaceAll('\\', '/')
    const content = String(source.content ?? '')
    for (const rule of rules) {
      const inScope =
        rule.scope === 'evidence' ? EVIDENCE_FILES.includes(file) : /\.(?:ts|tsx|mts|cts|sql)$/.test(file)
      if (!inScope) continue
      content.split(/\r?\n/).forEach((line, index) => {
        if (rule.pattern.test(line)) findings.push({ rule: rule.id, file, line: index + 1 })
      })
    }
  }
  return findings
}

function collectClaimSources(root) {
  const sources = []
  for (const file of EVIDENCE_FILES) {
    const path = join(root, file)
    if (existsSync(path)) sources.push({ file, content: readFileSync(path, 'utf8') })
  }
  for (const directory of LEGACY_SOURCE_ROOTS) {
    const absolute = join(root, directory)
    if (!existsSync(absolute)) continue
    for (const file of walkFiles(absolute, (candidate) => /\.(?:ts|tsx|mts|cts|sql)$/.test(candidate))) {
      sources.push({
        file: relative(root, file).split('\\').join('/'),
        content: readFileSync(file, 'utf8')
      })
    }
  }
  return sources
}

export function verifyPackagedSkillArtifact(root) {
  const release = join(root, 'apps', 'desktop', 'release')
  if (!existsSync(release)) return { ok: false, reason: 'PACKAGED_RELEASE_DIR_MISSING' }
  const archDir = readdirSync(release, { withFileTypes: true }).find(
    (entry) => entry.isDirectory() && entry.name.startsWith('mac-')
  )
  if (archDir === undefined) return { ok: false, reason: 'PACKAGED_ARCH_DIR_MISSING' }
  const skillsRoot = join(
    release,
    archDir.name,
    'agent2live.app',
    'Contents',
    'Resources',
    'server',
    'skills'
  )
  try {
    assertBundledSkillFiles(skillsRoot)
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error)
    }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(skillsRoot, BUNDLED_SKILL_ID, 'manifest.json'), 'utf8'))
  } catch {
    return { ok: false, reason: 'PACKAGED_SKILL_MANIFEST_INVALID' }
  }
  if (manifest === null || typeof manifest !== 'object') {
    return { ok: false, reason: 'PACKAGED_SKILL_MANIFEST_INVALID' }
  }
  if (manifest.id !== BUNDLED_SKILL_ID || manifest.version !== BUNDLED_SKILL_VERSION) {
    return {
      ok: false,
      reason: `PACKAGED_SKILL_VERSION_MISMATCH:${String(manifest.version ?? 'missing')}`
    }
  }
  return { ok: true, id: manifest.id, version: manifest.version }
}

function git(root, args) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return result.status === 0 ? result.stdout.trim() : null
}

export function inspectRepository(root) {
  const sourceCommit = git(root, ['rev-parse', 'HEAD'])
  const status = git(root, ['status', '--porcelain=v1', '--untracked-files=normal'])
  return { sourceCommit, dirty: status === null ? null : status.length > 0 }
}

function executeCheck(definition, { root, env }) {
  const startedAt = Date.now()
  const reportPath =
    definition.kind === 'e2e'
      ? join(tmpdir(), `agent2live-phase2-e2e-${process.pid}-${startedAt}.json`)
      : null
  const result = spawnSync('pnpm', definition.args, {
    cwd: root,
    env: reportPath === null ? env : { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath },
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const tail = sanitizeOutputTail(`${result.stdout ?? ''}${result.stderr ?? ''}`, { root })
  let stats = null
  if (reportPath !== null && existsSync(reportPath)) {
    try {
      stats = JSON.parse(readFileSync(reportPath, 'utf8')).stats ?? null
    } catch {
      stats = null
    }
    rmSync(reportPath, { force: true })
  }
  return {
    exitCode: typeof result.status === 'number' ? result.status : null,
    durationMs: Date.now() - startedAt,
    tail,
    stats
  }
}

function commandCheckResult(definition, outcome, root) {
  return {
    id: definition.id,
    command: definition.command,
    status: outcome.exitCode === 0 ? 'pass' : 'fail',
    exitCode: outcome.exitCode,
    durationMs: outcome.durationMs,
    tail: sanitizeOutputTail(outcome.tail, { root }),
    reason: outcome.exitCode === 0 ? null : `${definition.id.toUpperCase().replaceAll('-', '_')}_FAILED`
  }
}

function blockedCheckResult(definition, code, message) {
  return {
    id: definition.id,
    command: definition.command,
    status: 'blocked',
    exitCode: null,
    durationMs: 0,
    tail: '',
    reason: code,
    detail: message
  }
}

export function evaluatePhase2Gate({
  checks,
  claims = [],
  packagedSkill = null,
  repository = null,
  generatedAt = new Date().toISOString()
}) {
  const reasons = []
  let status = 'pass'
  const ids = new Set(checks.map((entry) => entry.id))
  for (const definition of PHASE2_CHECKS) {
    if (!ids.has(definition.id)) {
      status = worstStatus(status, 'fail')
      reasons.push({
        severity: 'fail',
        code: 'REQUIRED_CHECK_MISSING',
        message: `${definition.command} was not executed`
      })
    }
  }
  for (const entry of checks) {
    if (entry.status === 'fail') {
      status = worstStatus(status, 'fail')
      reasons.push({
        severity: 'fail',
        code: entry.reason ?? 'CHECK_FAILED',
        message: `${entry.command} failed`
      })
    } else if (entry.status !== 'pass') {
      status = worstStatus(status, 'blocked')
      reasons.push({
        severity: 'blocked',
        code: entry.reason ?? 'CHECK_NOT_PASSED',
        message: entry.detail ?? `${entry.command} did not produce a passing result`
      })
    }
  }
  for (const finding of claims) {
    status = worstStatus(status, 'fail')
    reasons.push({
      severity: 'fail',
      code: 'PROHIBITED_EVIDENCE_CLAIM',
      message: `${finding.rule} at ${finding.file}:${finding.line}`
    })
  }
  if (packagedSkill !== null && packagedSkill.ok !== true) {
    status = worstStatus(status, 'fail')
    reasons.push({
      severity: 'fail',
      code: packagedSkill.reason ?? 'PACKAGED_SKILL_MISSING',
      message: 'packaged server is missing the versioned Layer Skill or its manifest'
    })
  }
  const totalDurationMs = checks.reduce(
    (total, entry) => total + (Number.isInteger(entry.durationMs) ? entry.durationMs : 0),
    0
  )
  return {
    schemaVersion: PHASE2_SCHEMA_VERSION,
    gate: 'PHASE2',
    status,
    exitCode: exitCodeFor(status),
    generatedAt,
    sourceCommit: repository?.sourceCommit ?? null,
    dirty: repository?.dirty ?? null,
    totalDurationMs,
    checks,
    claims: {
      status: claims.length === 0 ? 'pass' : 'fail',
      findings: claims
    },
    packagedSkill:
      packagedSkill === null
        ? { status: 'not-run' }
        : {
            status: packagedSkill.ok === true ? 'pass' : 'fail',
            id: packagedSkill.id ?? null,
            version: packagedSkill.version ?? null,
            reason: packagedSkill.ok === true ? null : (packagedSkill.reason ?? null)
          },
    reasons
  }
}

export function runPhase2Gate(options = {}) {
  const root = resolve(options.root ?? process.cwd())
  const env = options.env ?? process.env
  const runner = options.runCommand ?? executeCheck
  const preflight = options.inspectE2EPrerequisites ?? inspectE2EPrerequisites
  const verifySkill = options.verifyPackagedSkill ?? verifyPackagedSkillArtifact
  const claimsInspector = options.inspectClaims ?? (() => scanClaimSources(collectClaimSources(root)))
  const repositoryInspector = options.inspectRepository ?? inspectRepository
  const checks = []
  let packagedSkill = null
  for (const definition of PHASE2_CHECKS) {
    if (definition.kind === 'e2e') {
      const prerequisite = preflight({ root, env })
      if (!prerequisite.ok) {
        checks.push(blockedCheckResult(definition, prerequisite.code, prerequisite.message))
        continue
      }
    }
    if (definition.kind === 'pack' && process.platform !== 'darwin') {
      checks.push(
        blockedCheckResult(
          definition,
          'PACKAGED_PLATFORM_UNSUPPORTED',
          'desktop packaging is only verified on macOS arm64'
        )
      )
      continue
    }
    let outcome
    try {
      outcome = runner(definition, { root, env })
    } catch (error) {
      outcome = {
        exitCode: null,
        durationMs: 0,
        tail: error instanceof Error ? error.message : String(error)
      }
    }
    if (definition.kind === 'e2e') {
      const classification = classifyE2ECheck({
        exitCode: outcome.exitCode,
        stats: outcome.stats ?? null,
        tail: outcome.tail ?? ''
      })
      checks.push({
        id: definition.id,
        command: definition.command,
        status: classification.status,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        tail: sanitizeOutputTail(outcome.tail, { root }),
        stats: outcome.stats ?? null,
        reason: classification.reason
      })
      continue
    }
    const result = commandCheckResult(definition, outcome, root)
    if (definition.kind === 'pack' && result.status === 'pass') {
      let skill
      try {
        skill = verifySkill(root)
      } catch (error) {
        skill = { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
      packagedSkill = skill
      if (skill.ok !== true) {
        result.status = 'fail'
        result.reason = skill.reason ?? 'PACKAGED_SKILL_MISSING'
      }
    }
    checks.push(result)
  }
  const result = evaluatePhase2Gate({
    checks,
    claims: claimsInspector(root),
    packagedSkill,
    repository: repositoryInspector(root),
    generatedAt: (options.now ?? new Date()).toISOString()
  })
  const evidencePath = options.evidencePath ?? PHASE2_EVIDENCE_PATH
  if (options.write !== false) {
    const target = resolve(root, evidencePath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(target, 0o600)
  }
  return result
}

const USAGE = [
  'Usage: node scripts/phase2-gate.mjs [options]',
  '',
  'Options:',
  `  --evidence <path>  Gate JSON path (default: ${PHASE2_EVIDENCE_PATH})`,
  '  --help             Print this help',
  ''
].join('\n')

function parseArguments(argv) {
  const options = { evidencePath: PHASE2_EVIDENCE_PATH, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--evidence') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new Error(`${argument} requires a path`)
      options.evidencePath = value
      index += 1
    } else if (argument === '--help') {
      options.help = true
    } else {
      throw new Error(`Unknown argument: ${argument}`)
    }
  }
  return options
}

export function main(argv = process.argv.slice(2), options = {}) {
  let parsed
  try {
    parsed = parseArguments(argv)
  } catch (error) {
    process.stderr.write(`phase2 gate: ${error.message}\n\n${USAGE}`)
    return 2
  }
  if (parsed.help) {
    process.stdout.write(USAGE)
    return 0
  }
  const root = resolve(options.root ?? process.cwd())
  let result
  try {
    result = runPhase2Gate({ root, evidencePath: parsed.evidencePath })
  } catch (error) {
    process.stderr.write(`phase2 gate: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  process.stdout.write(`Phase 2 gate: ${result.status.toUpperCase()} (exit ${result.exitCode})\n`)
  for (const entry of result.checks) {
    const suffix = entry.reason === null ? '' : ` reason=${entry.reason}`
    process.stdout.write(`- [${entry.status}] ${entry.command} (${entry.durationMs}ms)${suffix}\n`)
  }
  for (const reason of result.reasons) {
    process.stdout.write(`- [${reason.severity}] ${reason.code}: ${reason.message}\n`)
  }
  return result.exitCode
}

const isEntryPoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntryPoint) {
  process.exitCode = main()
}
