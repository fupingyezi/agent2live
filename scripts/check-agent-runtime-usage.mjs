#!/usr/bin/env node
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

// Only TypeScript sources participate; the rendered desktop bundles and build
// output never carry these boundaries.
const SCANNED_EXTENSIONS = /\.(?:ts|tsx|mts|cts)$/

// Tests construct harnesses, drive the loop and fake providers; the boundary
// rules describe production wiring, so every rule except provider-boundary
// skips them.
const TEST_FILE = /\.test\.tsx?$|(?:^|\/)__tests__\//

const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage', '.git', '.turbo'])

// A binding clause may contain comments and newlines, and `from` may follow the
// closing brace without whitespace, so the import grammar tolerates both.
// Imports and re-exports are matched separately so an unrelated statement
// cannot be swallowed into the next import's `from` clause.
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*`
const BRACED_BINDINGS = String.raw`\{(?:(?:\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)|[^}])*\}`
const IMPORT_BINDINGS = String.raw`(?:type\s*)?(?:[\w$]+\s*(?:,\s*(?:${BRACED_BINDINGS}|\*\s*as\s+\w+))?|${BRACED_BINDINGS}|\*\s*as\s+\w+)`
const IMPORT_STATEMENT = new RegExp(
  String.raw`\bimport${GAP}${IMPORT_BINDINGS}${GAP}from${GAP}['"][^'"]+['"]`,
  'g'
)
const EXPORT_FROM_STATEMENT =
  /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s*['"][^'"]+['"]/g
const BINDING_STATEMENTS = [IMPORT_STATEMENT, EXPORT_FROM_STATEMENT]
const STAR_REEXPORT = /^\s*export\s+(?:type\s+)?\*(?:\s+as\s+\w+)?\s+from\s*['"]/
const NAMESPACE_IMPORT = new RegExp(String.raw`^\s*import${GAP}(?:type${GAP})?\*${GAP}as${GAP}\w+`)

// 业务侧只要拿到适配器或 mock 工厂就能自行构造 Provider，因此绑定与后续使用都要拦。
const PROVIDER_ADAPTER_NAMES =
  'OpenAIChatProvider|SeedreamImageProvider|createMockChatProvider|createMockImageProvider|createMockArtProvider'

// Each rule's `allow` names production files that legitimately cross the
// boundary. Entries are exact paths or `/**` directory prefixes and are stale
// when no scanned file sits under them.
export const RULES = [
  {
    id: 'single-harness',
    files: ['apps/server/src/**'],
    // 匹配标识符本身，别名导入和重新绑定都无法绕过装配点检查。
    pattern: /\bcreateAgentHarness\b/,
    allow: ['apps/server/src/agent/adapter.ts'],
    exemptTests: true,
    hint: 'AgentHarness 只能在 agent/adapter.ts 构造一次'
  },
  {
    id: 'single-loop',
    files: ['apps/server/src/**', 'packages/**/src/**'],
    pattern: /from\s*['"]@agent2live\/agent-runtime['"]|from\s*['"][^'"]*loop\/engine['"]/,
    importPattern: /LoopEngine|runLoop|createChunkEmitter/,
    // 命名空间导入会把整包对象交给业务代码，无法从绑定名上识别 loop 符号。
    namespaceImports: true,
    // 动态导入整包或 loop/engine 与静态导入等价，同样不能出现在业务代码里。
    dynamicPattern: /import\s*\(\s*['"](?:@agent2live\/agent-runtime|[^'"]*loop\/engine)['"]\s*\)/,
    allow: [
      'packages/agent-runtime/src/**',
      // 启动扫描需要把审计错误追加到已有事件链，由共享的 chained emitter 承担。
      'apps/server/src/agent/sweep.ts'
    ],
    exemptTests: true,
    hint: 'loop 只能在 agent-runtime 包内使用；业务通过 AgentHarness 运行'
  },
  {
    id: 'package-deep-import',
    files: ['apps/server/src/**'],
    pattern: /@agent2live\/agent-runtime\/src\//,
    allow: [],
    exemptTests: true,
    hint: '不得深路径导入 agent-runtime 内部模块；只用包根公开导出'
  },
  {
    id: 'registry-internal',
    files: ['apps/server/src/**', 'packages/**/src/**'],
    pattern: /tools\/registry|createToolRegistry/,
    allow: ['packages/agent-runtime/src/**'],
    exemptTests: true,
    hint: 'ToolRegistry 只能在 agent-runtime 内部使用；业务通过 AgentHarness 执行工具'
  },
  {
    id: 'provider-classes',
    files: ['apps/server/src/**'],
    pattern: new RegExp(`from\\s*['"][^'"]*@agent2live\\/providers['"][\\s\\S]*?(${PROVIDER_ADAPTER_NAMES})`),
    bindingPattern: /from\s*['"][^'"]*@agent2live\/providers['"]/,
    bindingNames: new RegExp(PROVIDER_ADAPTER_NAMES),
    allow: ['apps/server/src/agent/gateway-provider.ts', 'apps/server/src/services/provider-registry.ts'],
    exemptTests: true,
    spanLines: true,
    hint: '业务代码不得直接实例化 Provider 适配器'
  },
  {
    id: 'provider-generate',
    files: ['apps/server/src/**'],
    pattern: /\b(provider|chatProvider|imageProvider)\.generate\s*\(/,
    allow: [
      'apps/server/src/agent/gateway-provider.ts',
      // 健康探针必须直接调用 provider，它们是 Provider 可用性的唯一观测点。
      'apps/server/src/services/provider-probes.ts',
      // 以下服务仍在直接调用 Provider，迁移到 Agent 工具后必须移除豁免：
      'apps/server/src/services/generations.ts',
      'apps/server/src/services/prompt-suggestions.ts',
      'apps/server/src/services/prompt-sync.ts'
    ],
    exemptTests: true,
    hint: '业务代码不得直接调用 provider.generate；经 Agent 工具执行'
  },
  {
    id: 'dynamic-import',
    files: ['apps/server/src/**'],
    pattern: /import\(\s*['"][^'"]*(@agent2live\/providers|services\/provider-registry)/,
    allow: [],
    exemptTests: true,
    hint: '不得用动态 import 绕过 Provider 边界'
  },
  {
    id: 'provider-fetch',
    files: ['apps/server/src/**'],
    pattern: /\bfetch\s*\(/,
    allow: ['apps/server/src/http/**', 'apps/server/src/agent/gateway-provider.ts'],
    exemptTests: true,
    hint: '业务代码不得直接 fetch Provider 端点'
  },
  {
    id: 'provider-boundary',
    files: ['apps/server/src/**'],
    // 同时匹配 registry 导入，避免用别名绑定绕过类型引用检查。
    pattern: /from\s+['"][^'"]*services\/provider-registry['"]|ProviderRegistry/,
    allow: [
      'apps/server/src/services/provider-registry.ts',
      'apps/server/src/services/provider-probes.ts',
      'apps/server/src/services/provider-diagnostics.ts',
      'apps/server/src/services/container.ts',
      'apps/server/src/agent/gateway-provider.ts',
      'apps/server/src/agent/adapter.test.ts',
      'apps/server/src/agent/sweep.test.ts',
      // 验收测试把该标识当作扫描词，断言运行时包内部零引用，不构成 Provider 依赖。
      'apps/server/src/agent/agent-layer-acceptance.test.ts',
      // 以下服务仍在直接调用 Provider，迁移到 Agent 工具后必须移除豁免：
      'apps/server/src/services/prompt-suggestions.ts',
      'apps/server/src/services/prompt-sync.ts',
      'apps/server/src/services/generations.ts'
    ],
    exemptTests: false,
    hint: '业务代码不得直接调用 Provider；通过 AgentDefinition 与工具执行'
  }
]

const globCache = new Map()

// Rule file scopes use `/**` and `*` globs; allow entries use exact paths or a
// trailing `/**` only, so the two semantics stay separate.
function globToRegExp(glob) {
  const cached = globCache.get(glob)
  if (cached !== undefined) return cached
  let source = '^'
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1
        if (glob[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (/[\\^$.+|()[\]{}?]/.test(char)) {
      source += `\\${char}`
    } else {
      source += char
    }
  }
  const regexp = new RegExp(`${source}$`)
  globCache.set(glob, regexp)
  return regexp
}

function normalizePath(file) {
  return file.replaceAll('\\', '/').replace(/^\.\//, '')
}

function isTestFile(file) {
  return TEST_FILE.test(file)
}

function matchesAnyGlob(file, globs) {
  return globs.some((glob) => globToRegExp(glob).test(file))
}

function matchesAllowEntry(file, entry) {
  if (!entry.endsWith('/**')) return file === entry
  const base = entry.slice(0, -3)
  return file === base || file.startsWith(`${base}/`)
}

function lineOf(source, offset) {
  let line = 1
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1
  }
  return line
}

function toHit(rule, file, line) {
  return { rule: rule.id, file, line, hint: rule.hint }
}

function scanLines(file, source, rule) {
  const hits = []
  source.split(/\r?\n/).forEach((line, index) => {
    if (!rule.pattern.test(line)) return
    hits.push(toHit(rule, file, index + 1))
  })
  return hits
}

function scanBindingStatements(file, source, modulePattern, namePattern, rule) {
  const hits = []
  for (const statementPattern of BINDING_STATEMENTS) {
    for (const match of source.matchAll(statementPattern)) {
      const statement = match[0]
      if (!modulePattern.test(statement)) continue
      const name = namePattern.exec(statement)
      if (name !== null) {
        hits.push(toHit(rule, file, lineOf(source, match.index + name.index)))
        continue
      }
      // 星号再导出与命名空间导入没有具名符号，但会把被守卫的模块整体暴露给业务代码。
      if (STAR_REEXPORT.test(statement)) hits.push(toHit(rule, file, lineOf(source, match.index)))
      if (rule.namespaceImports === true && NAMESPACE_IMPORT.test(statement)) {
        hits.push(toHit(rule, file, lineOf(source, match.index)))
      }
    }
  }
  return hits
}

function scanSourceMatches(file, source, pattern, rule) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  const regexp = new RegExp(pattern.source, flags)
  const hits = []
  for (const match of source.matchAll(regexp)) {
    hits.push(toHit(rule, file, lineOf(source, match.index)))
  }
  return hits
}

function scanSpanning(file, source, rule) {
  const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`
  const pattern = new RegExp(rule.pattern.source, flags)
  const hits = []
  for (const match of source.matchAll(pattern)) {
    const captured = match[1]
    const offset = captured === undefined ? match.index : match.index + match[0].lastIndexOf(captured)
    hits.push(toHit(rule, file, lineOf(source, offset)))
  }
  return hits
}

function sortAndDedupe(hits) {
  const seen = new Set()
  const unique = hits.filter((hit) => {
    const key = `${hit.rule}:${hit.line}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return unique.sort((left, right) => left.line - right.line || left.rule.localeCompare(right.rule))
}

// A null line means the hit is not anchored to source (a stale allowlist entry),
// so it is printed without a fabricated line number.
export function formatViolation(violation) {
  if (violation.line === null) return `${violation.rule} ${violation.file} ${violation.hint}`
  return `${violation.rule} ${violation.file}:${violation.line} ${violation.hint}`
}

export function scanFile(file, source, rules = RULES) {
  const normalized = normalizePath(file)
  const hits = []
  for (const rule of rules) {
    if (!matchesAnyGlob(normalized, rule.files)) continue
    if (rule.exemptTests === true && isTestFile(normalized)) continue
    if (rule.allow.some((entry) => matchesAllowEntry(normalized, entry))) continue
    let specialized = false
    if (rule.importPattern !== undefined) {
      specialized = true
      hits.push(...scanBindingStatements(normalized, source, rule.pattern, rule.importPattern, rule))
    }
    if (rule.bindingNames !== undefined) {
      specialized = true
      hits.push(...scanBindingStatements(normalized, source, rule.bindingPattern, rule.bindingNames, rule))
    }
    if (rule.dynamicPattern !== undefined) {
      specialized = true
      hits.push(...scanSourceMatches(normalized, source, rule.dynamicPattern, rule))
    }
    if (rule.spanLines === true) {
      specialized = true
      hits.push(...scanSpanning(normalized, source, rule))
    }
    if (!specialized) hits.push(...scanLines(normalized, source, rule))
  }
  return sortAndDedupe(hits)
}

export function scanAll(files, rules = RULES) {
  return files.flatMap(({ file, source }) => scanFile(file, source, rules))
}

// A stale entry is one that no scanned file can ever unlock: the named file is
// missing, or it falls outside the rule's own file scope. Pattern hits are not
// required, so an allowlist entry stays valid while its file exists.
export function validateAllowlist(scannedFiles, rules = RULES) {
  const normalized = scannedFiles.map(normalizePath)
  const hits = []
  for (const rule of rules) {
    const scoped = normalized.filter((file) => matchesAnyGlob(file, rule.files))
    for (const entry of rule.allow) {
      if (scoped.some((file) => matchesAllowEntry(file, entry))) continue
      hits.push({
        rule: 'stale-allowlist',
        file: entry,
        line: null,
        hint: `${rule.id} 的 allowlist 条目已过期：文件不存在或未纳入扫描`
      })
    }
  }
  return hits
}

function walk(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) walk(full, files)
    } else if (entry.isFile() && SCANNED_EXTENSIONS.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

function globRoot(glob) {
  const wildcard = glob.indexOf('*')
  if (wildcard === -1) return glob
  return glob.slice(0, wildcard).replace(/\/+$/, '')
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
  const roots = [...new Set(RULES.flatMap((rule) => rule.files.map(globRoot)))]
  const files = roots.flatMap((root) => walk(join(REPO_ROOT, root))).sort()
  const scanned = files.map((file) => ({
    file: relative(REPO_ROOT, file).replaceAll('\\', '/'),
    source: readFileSync(file, 'utf8')
  }))
  const violations = [...scanAll(scanned), ...validateAllowlist(scanned.map((entry) => entry.file))]

  if (violations.length === 0) {
    console.log('Agent runtime usage gate passed')
    return
  }

  for (const violation of violations) {
    console.error(formatViolation(violation))
  }
  console.error(`\n共 ${violations.length} 处 agent-runtime 使用违规。`)
  process.exitCode = 1
}

if (isDirectRun()) runCli()
