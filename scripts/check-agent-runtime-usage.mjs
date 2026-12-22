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

// Import/export statements are parsed character by character: comments and
// strings inside a binding clause make a backtracking regex exponential, while
// a single pass keeps every input linear.
const IDENT_START = /[A-Za-z_$]/
const IDENT_CHAR = /[\w$]/

// A slash starts a regex literal when the previous significant token expects an
// operand; otherwise it is division or the start of a comment. Keeping regex
// literals opaque prevents a quote or slash inside them from desyncing the
// scanner and hiding later imports.
const REGEX_PREFIX_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>'
])
const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await'
])

function canStartRegex(lastToken) {
  if (lastToken === null) return true
  return REGEX_PREFIX_PUNCT.has(lastToken) || REGEX_PREFIX_KEYWORDS.has(lastToken)
}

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
    allow: ['apps/server/src/application/agent/adapter.ts'],
    exemptTests: true,
    hint: 'AgentHarness 只能在 application/agent/adapter.ts 构造一次'
  },
  {
    id: 'single-loop',
    files: ['apps/server/src/**', 'packages/**/src/**'],
    bindingModule: /^@agent2live\/agent-runtime$|loop\/engine$/,
    bindingNames: /LoopEngine|runLoop|createChunkEmitter/,
    // 命名空间导入会把整包对象交给业务代码，无法从绑定名上识别 loop 符号。
    namespaceImports: true,
    // 动态导入整包或 loop/engine 与静态导入等价，同样不能出现在业务代码里。
    dynamicPattern: /import\s*\(\s*['"](?:@agent2live\/agent-runtime|[^'"]*loop\/engine)['"]\s*\)/,
    allow: [
      'packages/agent-runtime/src/**',
      // 启动扫描需要把审计错误追加到已有事件链，由共享的 chained emitter 承担。
      'apps/server/src/application/agent/sweep.ts'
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
    bindingModule: /@agent2live\/providers$/,
    bindingNames: new RegExp(PROVIDER_ADAPTER_NAMES),
    // 命名空间导入可能不出现类名，需在使用处继续追踪。
    usageAfterBinding: true,
    allow: [
      'apps/server/src/application/agent/gateway-provider.ts',
      'apps/server/src/domains/provider/services/provider-registry.ts'
    ],
    exemptTests: true,
    hint: '业务代码不得直接实例化 Provider 适配器'
  },
  {
    id: 'provider-generate',
    files: ['apps/server/src/**'],
    pattern: /\b(provider|chatProvider|imageProvider)\.generate\s*\(/,
    allow: [
      'apps/server/src/application/agent/gateway-provider.ts',
      // 图像工具共用同一层字节摘要校验；调用方仍是 Agent 工具回调。
      'apps/server/src/application/agent/image-provider.ts',
      // 健康探针必须直接调用 provider，它们是 Provider 可用性的唯一观测点。
      'apps/server/src/domains/provider/services/provider-probes.ts',
      // image.generate 工具的宿主实现只在共享运行的工具执行内调用图像 Provider。
      'apps/server/src/domains/live2d/preparation/ready-art-provider.ts',
      // live2d 域的 asset.generate 工具实现只在共享运行的工具执行内调用图像 Provider。
      'apps/server/src/domains/live2d/layers/agent-tools.ts',
      // artwork 域的 image.generate 工具是立绘生成唯一的 Provider 调用边界。
      'apps/server/src/domains/artwork/agent/agent-tools.ts',
      // live2d.board.generate 工具通过共享运行执行，不维护独立工具循环。
      'apps/server/src/domains/live2d/preparation/board-generation.ts'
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
    allow: [
      'apps/server/src/platform/http/**',
      'apps/server/src/application/agent/gateway-provider.ts',
      // 独立 reporter 只向回环 sidecar 上报脱敏信号，不调用任何 Provider 或模型接口。
      'apps/server/src/hook-reporter.ts',
      // See-through 适配器与 Provider 适配器同级，直接访问 worker/Space 端点，只由工具运行调用。
      'apps/server/src/domains/live2d/layers/see-through-hf.ts',
      'apps/server/src/domains/live2d/layers/see-through-worker.ts'
    ],
    exemptTests: true,
    hint: '业务代码不得直接 fetch Provider 端点'
  },
  {
    id: 'provider-boundary',
    files: ['apps/server/src/**'],
    // 同时匹配 registry 导入，避免用别名绑定绕过类型引用检查。
    pattern: /from\s+['"][^'"]*services\/provider-registry['"]|ProviderRegistry/,
    allow: [
      'apps/server/src/domains/provider/services/provider-registry.ts',
      'apps/server/src/domains/provider/services/provider-probes.ts',
      'apps/server/src/domains/provider/services/provider-diagnostics.ts',
      // 领域公共入口只再导出服务与注册函数，不构成新的 Provider 调用路径。
      'apps/server/src/domains/provider/index.ts',
      'apps/server/src/app/container.ts',
      'apps/server/src/application/agent/gateway-provider.ts',
      'apps/server/src/application/agent/__tests__/adapter.test.ts',
      'apps/server/src/application/agent/__tests__/sweep.test.ts',
      // image.generate 工具的宿主实现经共享运行执行，不构成第二套 Provider 调用循环。
      'apps/server/src/domains/live2d/preparation/ready-art-provider.ts',
      // live2d 域的 asset.generate 工具与 image.generate 同属宿主注入的生成回调。
      'apps/server/src/domains/live2d/layers/agent-tools.ts',
      // artwork 域的 image.generate 工具只从宿主取得已组装的 Provider 能力。
      'apps/server/src/domains/artwork/agent/agent-tools.ts',
      // live2d.board.generate 工具的 Provider 能力由容器注入，调用发生在工具内部。
      'apps/server/src/domains/live2d/preparation/board-generation.ts',
      // 验收测试把该标识当作扫描词，断言运行时包内部零引用，不构成 Provider 依赖。
      'apps/server/src/application/agent/__tests__/agent-layer-acceptance.test.ts'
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

function skipComment(source, index) {
  if (source[index] !== '/') return -1
  const next = source[index + 1]
  if (next === '/') {
    let cursor = index + 2
    while (cursor < source.length && source[cursor] !== '\n') cursor += 1
    return cursor
  }
  if (next === '*') {
    const close = source.indexOf('*/', index + 2)
    return close === -1 ? source.length : close + 2
  }
  return -1
}

function skipString(source, index) {
  const quote = source[index]
  let cursor = index + 1
  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2
      continue
    }
    if (source[cursor] === quote) return cursor + 1
    cursor += 1
  }
  return cursor
}

function skipRegex(source, index) {
  let cursor = index + 1
  let inClass = false
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === '\\') {
      cursor += 2
      continue
    }
    if (char === '\n') return -1
    if (char === '[') {
      inClass = true
      cursor += 1
      continue
    }
    if (char === ']') {
      inClass = false
      cursor += 1
      continue
    }
    if (char === '/' && !inClass) {
      cursor += 1
      while (cursor < source.length && IDENT_CHAR.test(source[cursor])) cursor += 1
      return cursor
    }
    cursor += 1
  }
  return -1
}

function skipTrivia(source, index) {
  let cursor = index
  while (cursor < source.length) {
    const char = source[cursor]
    if (/\s/.test(char)) {
      cursor += 1
      continue
    }
    if (char === '/') {
      const commentEnd = skipComment(source, cursor)
      if (commentEnd !== -1) {
        cursor = commentEnd
        continue
      }
    }
    break
  }
  return cursor
}

function readWord(source, index) {
  let cursor = index
  while (cursor < source.length && IDENT_CHAR.test(source[cursor])) cursor += 1
  return { word: source.slice(index, cursor), end: cursor }
}

function startsWithKeyword(source, index, word) {
  return (
    source.startsWith(word, index) &&
    !IDENT_CHAR.test(source[index - 1] ?? '') &&
    !IDENT_CHAR.test(source[index + word.length] ?? '')
  )
}

function parseModuleString(source, index) {
  const quote = source[index]
  if (quote !== "'" && quote !== '"') return null
  let cursor = index + 1
  let value = ''
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === '\\') {
      value += source[cursor + 1] ?? ''
      cursor += 2
      continue
    }
    if (char === quote) return { value, end: cursor + 1 }
    value += char
    cursor += 1
  }
  return null
}

function parseBracedBindings(source, index, context) {
  // Brace pairs are matched once per file, so a candidate resolves its close in
  // O(1). Opens past the last '}' can never close and fail immediately.
  if (index > context.lastBraceClose) return -1
  const close = context.braceCloses.get(index)
  return close === undefined ? -1 : close + 1
}

function parseNamespaceBinding(source, index) {
  let cursor = skipTrivia(source, index + 1)
  if (!startsWithKeyword(source, cursor, 'as')) return -1
  cursor = skipTrivia(source, cursor + 2)
  if (cursor >= source.length || !IDENT_START.test(source[cursor])) return -1
  return readWord(source, cursor).end
}

function parseImportStatement(source, start, keywordEnd, context) {
  let cursor = skipTrivia(source, keywordEnd)
  const first = source[cursor]
  if (first === '(' || first === '.') return null
  if (startsWithKeyword(source, cursor, 'type')) {
    const afterType = skipTrivia(source, cursor + 4)
    const next = source[afterType]
    if (next === '{' || next === '*' || (next !== undefined && IDENT_START.test(next))) {
      cursor = afterType
    }
  }
  const bindingsStart = cursor
  let bindingsEnd = cursor
  let namespace = false
  const binding = source[cursor]
  if (binding === '{') {
    const end = parseBracedBindings(source, cursor, context)
    if (end === -1) return null
    bindingsEnd = end
    cursor = end
  } else if (binding === '*') {
    const end = parseNamespaceBinding(source, cursor)
    if (end === -1) return null
    namespace = true
    bindingsEnd = end
    cursor = end
  } else if (binding !== undefined && IDENT_START.test(binding)) {
    const identifier = readWord(source, cursor)
    bindingsEnd = identifier.end
    cursor = skipTrivia(source, identifier.end)
    if (source[cursor] === ',') {
      const afterComma = skipTrivia(source, cursor + 1)
      if (source[afterComma] === '{') {
        const end = parseBracedBindings(source, afterComma, context)
        if (end === -1) return null
        bindingsEnd = end
        cursor = end
      } else if (source[afterComma] === '*') {
        const end = parseNamespaceBinding(source, afterComma)
        if (end === -1) return null
        namespace = true
        bindingsEnd = end
        cursor = end
      } else return null
    }
  } else return null
  cursor = skipTrivia(source, cursor)
  if (!startsWithKeyword(source, cursor, 'from')) return null
  cursor = skipTrivia(source, cursor + 4)
  const specifier = parseModuleString(source, cursor)
  if (specifier === null) return null
  return {
    kind: 'import',
    start,
    end: specifier.end,
    module: specifier.value,
    namespace,
    bindingsStart,
    bindingsEnd
  }
}

function parseExportStatement(source, start, keywordEnd, context) {
  let cursor = skipTrivia(source, keywordEnd)
  if (startsWithKeyword(source, cursor, 'type')) {
    const afterType = skipTrivia(source, cursor + 4)
    if (source[afterType] === '{' || source[afterType] === '*') cursor = afterType
  }
  const bindingsStart = cursor
  let bindingsEnd = cursor
  let star = false
  const binding = source[cursor]
  if (binding === '{') {
    const end = parseBracedBindings(source, cursor, context)
    if (end === -1) return null
    bindingsEnd = end
    cursor = end
  } else if (binding === '*') {
    star = true
    let afterStar = skipTrivia(source, cursor + 1)
    if (startsWithKeyword(source, afterStar, 'as')) {
      afterStar = skipTrivia(source, afterStar + 2)
      if (afterStar >= source.length || !IDENT_START.test(source[afterStar])) return null
      const identifier = readWord(source, afterStar)
      bindingsEnd = identifier.end
      cursor = identifier.end
    } else {
      bindingsEnd = cursor + 1
      cursor += 1
    }
  } else return null
  cursor = skipTrivia(source, cursor)
  if (!startsWithKeyword(source, cursor, 'from')) return null
  cursor = skipTrivia(source, cursor + 4)
  const specifier = parseModuleString(source, cursor)
  if (specifier === null) return null
  return {
    kind: 'export',
    start,
    end: specifier.end,
    module: specifier.value,
    star,
    bindingsStart,
    bindingsEnd
  }
}

function* lexTokens(source) {
  let cursor = 0
  let lastToken = null
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === '/') {
      const commentEnd = skipComment(source, cursor)
      if (commentEnd !== -1) {
        cursor = commentEnd
        continue
      }
      if (canStartRegex(lastToken)) {
        const regexEnd = skipRegex(source, cursor)
        if (regexEnd !== -1) {
          yield { type: 'other', start: cursor, end: regexEnd }
          cursor = regexEnd
          lastToken = 'value'
          continue
        }
      }
      yield { type: 'punct', value: '/', start: cursor, end: cursor + 1 }
      cursor += 1
      lastToken = 'value'
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const end = skipString(source, cursor)
      yield { type: 'other', start: cursor, end }
      cursor = end
      lastToken = 'value'
      continue
    }
    if (/\s/.test(char)) {
      cursor += 1
      continue
    }
    if (IDENT_START.test(char)) {
      const { word, end } = readWord(source, cursor)
      yield { type: 'word', value: word, start: cursor, end }
      cursor = end
      lastToken = word
      continue
    }
    if (/[0-9]/.test(char)) {
      let end = cursor + 1
      while (end < source.length && /[0-9A-Za-z_.]/.test(source[end])) end += 1
      yield { type: 'other', start: cursor, end }
      cursor = end
      lastToken = 'value'
      continue
    }
    if ((char === '+' || char === '-') && source[cursor + 1] === char) {
      yield { type: 'other', start: cursor, end: cursor + 2 }
      cursor += 2
      lastToken = 'value'
      continue
    }
    yield { type: 'punct', value: char, start: cursor, end: cursor + 1 }
    cursor += 1
    lastToken = char
  }
}

function buildBraceMap(source) {
  const braceCloses = new Map()
  const stack = []
  let lastBraceClose = -1
  for (const token of lexTokens(source)) {
    if (token.type !== 'punct') continue
    if (token.value === '{') stack.push(token.start)
    else if (token.value === '}') {
      lastBraceClose = token.start
      const open = stack.pop()
      if (open !== undefined) braceCloses.set(open, token.start)
    }
  }
  return { braceCloses, lastBraceClose }
}

function scanModuleBindings(source) {
  const statements = []
  const context = buildBraceMap(source)
  let coveredUntil = -1
  for (const token of lexTokens(source)) {
    if (token.start < coveredUntil || token.type !== 'word') continue
    if (token.value === 'import') {
      const statement = parseImportStatement(source, token.start, token.end, context)
      if (statement !== null) {
        statements.push(statement)
        coveredUntil = statement.end
      }
    } else if (token.value === 'export') {
      const statement = parseExportStatement(source, token.start, token.end, context)
      if (statement !== null) {
        statements.push(statement)
        coveredUntil = statement.end
      }
    }
  }
  return statements
}

function scanBindings(file, source, modulePattern, namePattern, rule) {
  const hits = []
  const bindingPattern = new RegExp(namePattern.source, namePattern.flags.replace('g', ''))
  const usagePattern = new RegExp(
    namePattern.source,
    namePattern.flags.includes('g') ? namePattern.flags : `${namePattern.flags}g`
  )
  // A single match list serves every statement; ends increase in source order,
  // so one forward pointer finds the first usage after each binding without
  // rescanning the tail.
  const usageMatches = rule.usageAfterBinding === true ? [...source.matchAll(usagePattern)] : []
  let usagePointer = 0
  for (const statement of scanModuleBindings(source)) {
    if (!modulePattern.test(statement.module)) continue
    const bindings = source.slice(statement.bindingsStart, statement.bindingsEnd)
    const name = bindingPattern.exec(bindings)
    if (name !== null) {
      hits.push(toHit(rule, file, lineOf(source, statement.bindingsStart + name.index)))
    } else if (statement.kind === 'export' && statement.star) {
      hits.push(toHit(rule, file, lineOf(source, statement.start)))
    } else if (statement.kind === 'import' && rule.namespaceImports === true && statement.namespace) {
      hits.push(toHit(rule, file, lineOf(source, statement.start)))
    }
    if (rule.usageAfterBinding === true) {
      while (usagePointer < usageMatches.length && usageMatches[usagePointer].index < statement.end) {
        usagePointer += 1
      }
      if (usagePointer < usageMatches.length) {
        hits.push(toHit(rule, file, lineOf(source, usageMatches[usagePointer].index)))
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
    if (rule.bindingNames !== undefined) {
      specialized = true
      hits.push(...scanBindings(normalized, source, rule.bindingModule, rule.bindingNames, rule))
    }
    if (rule.dynamicPattern !== undefined) {
      specialized = true
      hits.push(...scanSourceMatches(normalized, source, rule.dynamicPattern, rule))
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
