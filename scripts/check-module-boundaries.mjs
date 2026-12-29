import ts from 'typescript'
import { posix } from 'node:path'

import { compareViolations, isDirectRun, lineNumber, runCheck, scriptKindFor } from './code-style-shared.mjs'

const COMPONENT_BARRELS = new Set([
  'apps/desktop/src/renderer/studio/components/index.ts',
  'apps/desktop/src/renderer/studio/live2d/index.ts',
  'apps/desktop/src/renderer/studio/art/components/index.ts'
])

const PUBLIC_MODULE_ALIASES = [
  '@desktop/shared',
  '@renderer/shared',
  '@studio/agent-management',
  '@studio/agent-run',
  '@studio/api',
  '@studio/art',
  '@studio/art/components',
  '@studio/components',
  '@studio/hooks',
  '@studio/live2d',
  '@studio/pets',
  '@studio/providers',
  '@studio/routes'
].sort((left, right) => right.length - left.length)

const RENDERER_ALIASES = ['@renderer/', '@studio/']
const STUDIO_MODULES = new Set([
  'agent-management',
  'agent-run',
  'api',
  'art',
  'components',
  'hooks',
  'live2d',
  'pets',
  'providers',
  'routes'
])
const STUDIO_PREFIX = 'apps/desktop/src/renderer/studio/'
const SERVER_SRC = 'apps/server/src/'
const SERVER_APP = `${SERVER_SRC}app/`
const SERVER_APP_ROOT = `${SERVER_SRC}app`
const SERVER_DOMAINS = `${SERVER_SRC}domains/`
const SERVER_PLATFORM = `${SERVER_SRC}platform/`
const SERVER_APPLICATION = `${SERVER_SRC}application/`
const BANNED_UI_KIT_EXPORTS = new Set([
  'AppFrame',
  'NavigationRail',
  'WorkbenchLayout',
  'InspectorSection',
  'StageRail',
  'ReviewFooter'
])

function isComponentBarrel(path) {
  return COMPONENT_BARRELS.has(path) || /^packages\/ui-kit\/src\/components\/[^/]+\/index\.ts$/.test(path)
}

function hasJsDoc(text, node) {
  const comments = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []
  return comments.some((comment) => {
    const content = text.slice(comment.pos, comment.end).trim()
    return content.startsWith('/**') && content.replace(/[/*\s]/g, '').length > 0
  })
}

function resolvedImport(file, specifier) {
  return posix.normalize(posix.join(posix.dirname(file.path), specifier))
}

function studioModule(file) {
  if (!file.path.startsWith(STUDIO_PREFIX)) return null
  const [name] = file.path.slice(STUDIO_PREFIX.length).split('/')
  return name && STUDIO_MODULES.has(name) ? name : null
}

// 导入目标可能省略 .ts、省略 /index 或带结尾斜杠，统一成不带扩展名的模块路径再比较。
function canonicalModulePath(target) {
  const trimmed = target.replace(/\/+$/, '')
  const withoutExtension = trimmed.endsWith('.ts') ? trimmed.slice(0, -'.ts'.length) : trimmed
  return withoutExtension.endsWith('/index') ? withoutExtension.slice(0, -'/index'.length) : withoutExtension
}

// 领域公共入口只有 domains/<name> 目录和它的 index；更深的目标都属于领域内部实现。
function serverDomainTarget(target) {
  if (!target.startsWith(SERVER_DOMAINS)) return null
  const [name, ...rest] = target.slice(SERVER_DOMAINS.length).split('/')
  if (!name) return null
  return { name, internal: rest.length > 0 }
}

function serverDomain(path) {
  if (!path.startsWith(SERVER_DOMAINS)) return null
  const [name, ...rest] = path.slice(SERVER_DOMAINS.length).split('/')
  return name && rest.length > 0 ? name : null
}

function serverArea(path) {
  if (!path.startsWith(SERVER_SRC)) return null
  if (serverDomain(path)) return 'domain'
  if (path.startsWith(SERVER_PLATFORM)) return 'platform'
  if (path.startsWith(SERVER_APP)) return 'app'
  if (path.startsWith(SERVER_APPLICATION)) return 'application'
  return 'root'
}

function scanServerImports(file, line, target, violations) {
  const area = serverArea(file.path)
  if (!area) return

  const canonical = canonicalModulePath(target)

  if (
    file.path.startsWith(SERVER_DOMAINS) &&
    (canonical === SERVER_APP_ROOT || canonical.startsWith(SERVER_APP))
  ) {
    violations.push({ path: file.path, line, rule: 'server-domain-app-import' })
  }

  const domain = serverDomainTarget(canonical)
  if (!domain) return

  // platform 是基础设施层，领域公共入口同样不可依赖，只报告这一条更具体的规则。
  if (area === 'platform') {
    violations.push({ path: file.path, line, rule: 'server-platform-domain-import' })
    return
  }
  if (!domain.internal) return

  if (area === 'domain') {
    if (serverDomain(file.path) !== domain.name) {
      violations.push({ path: file.path, line, rule: 'server-domain-internal-import' })
    }
    return
  }

  violations.push({ path: file.path, line, rule: 'server-domain-boundary' })
}

function scanBarrel(file, sourceFile, violations) {
  if (!isComponentBarrel(file.path)) return

  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement)) continue
    if (!statement.exportClause) {
      violations.push({
        path: file.path,
        line: lineNumber(sourceFile, statement.getStart(sourceFile)),
        rule: 'barrel-export-star'
      })
      continue
    }
    if (statement.isTypeOnly || hasJsDoc(file.content, statement)) continue
    violations.push({
      path: file.path,
      line: lineNumber(sourceFile, statement.getStart(sourceFile)),
      rule: 'barrel-missing-jsdoc'
    })
  }
}

// 共享契约和 OS 沙箱是底层包；Agent runtime 只能依赖契约与日志，不能认识业务宿主。
function scanRuntimePackageDependency(file, line, specifier, relativeTarget, violations) {
  const source = /^packages\/([^/]+)\//.exec(file.path)?.[1]
  const target =
    /^@agent2live\/([^/]+)/.exec(specifier)?.[1] ?? /^packages\/([^/]+)\//.exec(relativeTarget ?? '')?.[1]
  const application = relativeTarget?.startsWith('apps/')
  const independent = source === 'contracts' || source === 'sandbox-runtime'
  const runtime = source === 'agent-runtime'
  if (
    (independent || runtime) &&
    (application ||
      (target && target !== source && (independent || !['contracts', 'logging'].includes(target))))
  ) {
    violations.push({ path: file.path, line, rule: 'runtime-package-dependency' })
  }

  const testFile = /\.test\.tsx?$|(?:^|\/)__tests__\//.test(file.path)
  const deep =
    specifier.startsWith('@agent2live/agent-runtime/') ||
    relativeTarget?.startsWith('packages/agent-runtime/')
  if (source !== 'agent-runtime' && !testFile && deep) {
    violations.push({ path: file.path, line, rule: 'agent-runtime-deep-import' })
  }
}

function scanImports(file, sourceFile, violations) {
  const isElectronBoundary =
    file.path.startsWith('apps/desktop/src/main/') || file.path.startsWith('apps/desktop/src/preload/')

  for (const statement of sourceFile.statements) {
    if (
      !(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) ||
      !statement.moduleSpecifier ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    )
      continue
    const specifier = statement.moduleSpecifier.text
    const line = lineNumber(sourceFile, statement.getStart(sourceFile))
    const relativeTarget = specifier.startsWith('.') ? resolvedImport(file, specifier) : null

    scanRuntimePackageDependency(file, line, specifier, relativeTarget, violations)

    if (!ts.isImportDeclaration(statement)) continue
    if (specifier === '@agent2live/design-system') {
      violations.push({ path: file.path, line, rule: 'legacy-ui-package' })
    }

    if (
      isElectronBoundary &&
      (RENDERER_ALIASES.some((prefix) => specifier.startsWith(prefix)) ||
        relativeTarget?.startsWith('apps/desktop/src/renderer/'))
    ) {
      violations.push({ path: file.path, line, rule: 'process-boundary' })
    }

    const deepAlias = PUBLIC_MODULE_ALIASES.includes(specifier)
      ? undefined
      : PUBLIC_MODULE_ALIASES.find((alias) => specifier.startsWith(`${alias}/`))
    if (deepAlias) {
      violations.push({ path: file.path, line, rule: 'barrel-deep-import' })
    }

    const module = studioModule(file)
    if (module && relativeTarget && !relativeTarget.startsWith(`${STUDIO_PREFIX}${module}/`)) {
      violations.push({ path: file.path, line, rule: 'barrel-relative-import' })
    }

    if (relativeTarget) scanServerImports(file, line, relativeTarget, violations)
  }
}

function scanUiKitRoot(file, sourceFile, violations) {
  if (file.path !== 'packages/ui-kit/src/index.ts') return

  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement)) continue
    if (
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === './patterns'
    ) {
      violations.push({
        path: file.path,
        line: lineNumber(sourceFile, statement.getStart(sourceFile)),
        rule: 'ui-kit-pattern-export'
      })
    }
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if (BANNED_UI_KIT_EXPORTS.has(element.name.text)) {
          violations.push({
            path: file.path,
            line: lineNumber(sourceFile, element.getStart(sourceFile)),
            rule: 'ui-kit-semantic-export'
          })
        }
      }
    }
  }
}

export function scanModuleBoundaries(files) {
  const violations = []
  for (const file of files) {
    const sourceFile = ts.createSourceFile(
      file.path,
      file.content,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(file.path)
    )
    scanBarrel(file, sourceFile, violations)
    scanImports(file, sourceFile, violations)
    scanUiKitRoot(file, sourceFile, violations)
  }
  return violations.sort(compareViolations)
}

function runCli() {
  runCheck({ roots: ['apps', 'packages'], extensions: ['.ts', '.tsx'] }, scanModuleBoundaries)
}

if (isDirectRun(import.meta.url)) runCli()
