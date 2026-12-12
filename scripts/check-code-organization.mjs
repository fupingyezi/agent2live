import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import {
  compareViolations,
  discoverFiles,
  exitCodeForViolations,
  isDirectRun,
  lineNumber,
  loadFiles,
  ROOT,
  scriptKindFor
} from './code-style-shared.mjs'

export const ORGANIZATION_ROOTS = ['apps', 'packages', 'scripts', 'e2e', 'spikes']
export const ORGANIZATION_EXTENSIONS = ['.ts', '.tsx']

// ESLint max-lines-per-function 50 → 本项目放宽到 80；SonarJS S2004 函数嵌套 4；Sonar S3776 认知复杂度 15。
export const HARD = { functionLines: 80, functionNestingDepth: 4, cognitive: 15 }

const EXEMPT_RE = /organization-exempt:\s*coordinator\s*[—-]\s*(\S.+?)(?:\s*\*\/|\s*$)/
const BASELINE_PATH = join(ROOT, 'scripts', 'style-baseline.json')

const NESTING_KINDS = new Set([
  'IfStatement',
  'ForStatement',
  'ForOfStatement',
  'ForInStatement',
  'WhileStatement',
  'DoStatement',
  'SwitchStatement',
  'CatchClause',
  'ConditionalExpression'
])
const LOGICAL_OPERATORS = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken])

function isFunctionNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  )
}

function isSameLogicalChain(node) {
  const parent = node.parent
  if (!parent || !ts.isBinaryExpression(parent)) return false
  if (!LOGICAL_OPERATORS.has(parent.operatorToken.kind)) return false
  return LOGICAL_OPERATORS.has(node.operatorToken?.kind)
}

// Sonar 认知复杂度的简化实现：结构 +1、每层嵌套再 +1；同类逻辑运算符序列只计一次。
// 嵌套函数按 SonarJS issue #3500 处理：自身不加外层结构分，内部嵌套从 0 起算。
export function cognitiveComplexity(root) {
  let score = 0
  const walk = (node, nesting) => {
    if (isFunctionNode(node)) {
      ts.forEachChild(node, (child) => walk(child, 0))
      return
    }
    const kind = ts.SyntaxKind[node.kind]
    let increment = 0
    let nextNesting = nesting
    if (NESTING_KINDS.has(kind)) {
      increment = 1 + nesting
      nextNesting = nesting + 1
    } else if (ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind)) {
      if (!isSameLogicalChain(node)) increment = 1
    }
    score += increment
    ts.forEachChild(node, (child) => walk(child, nextNesting))
  }
  ts.forEachChild(root, (child) => walk(child, 0))
  return score
}

function directName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text
  const parent = node.parent
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  return null
}

// 匿名函数用「最近具名祖先 + 同级序号」定位：行号会随无关插入漂移，不能作为基线键。
function symbolTable(sourceFile) {
  const symbols = new Map()
  const counters = new Map()
  const visit = (node, anchor) => {
    if (isFunctionNode(node)) {
      const direct = directName(node)
      let name
      if (direct) {
        name = direct
        counters.set(name, 0)
      } else {
        const ordinal = counters.get(anchor) ?? 0
        name = `${anchor}#${ordinal}`
        counters.set(anchor, ordinal + 1)
      }
      symbols.set(node, name)
      ts.forEachChild(node, (child) => visit(child, name))
      return
    }
    ts.forEachChild(node, (child) => visit(child, anchor))
  }
  visit(sourceFile, '<file>')
  return symbols
}

function readExemption(sourceFile, text, node) {
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []
  for (const range of ranges) {
    const matched = text.slice(range.pos, range.end).match(EXEMPT_RE)
    if (matched && matched[1].trim()) return matched[1].trim()
  }
  return null
}

// 只返回超硬阈值的度量项与豁免项：基线因此只冻结历史债务，体积可控。
export function measureFunctions(file) {
  const sourceFile = ts.createSourceFile(
    file.path,
    file.content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file.path)
  )
  const findings = []
  const symbols = symbolTable(sourceFile)
  const visit = (node, fnAncestors) => {
    if (isFunctionNode(node)) {
      const line = lineNumber(sourceFile, node.getStart(sourceFile))
      const end = lineNumber(sourceFile, node.getEnd())
      const symbol = symbols.get(node)
      const depth = fnAncestors.length + 1
      const lines = end - line + 1
      const cognitive = cognitiveComplexity(node)
      const reason = readExemption(sourceFile, file.content, node)

      if (lines > HARD.functionLines && !reason) {
        findings.push({ path: file.path, symbol, line, rule: 'function-lines', value: lines })
      }
      if (depth > HARD.functionNestingDepth) {
        findings.push({ path: file.path, symbol, line, rule: 'nested-functions', value: depth })
      }
      if (cognitive > HARD.cognitive) {
        findings.push({ path: file.path, symbol, line, rule: 'cognitive', value: cognitive })
      }
      if (reason) {
        findings.push({ path: file.path, symbol, line, rule: 'exemption', value: reason })
      }
    }
    ts.forEachChild(node, (child) =>
      visit(child, isFunctionNode(node) ? [...fnAncestors, node] : fnAncestors)
    )
  }
  visit(sourceFile, [])
  return findings
}

export function findingKey(finding) {
  return `${finding.path}:${finding.symbol}:${finding.rule}`
}

export function buildBaseline(files) {
  const entries = {}
  for (const file of files) {
    for (const finding of measureFunctions(file)) {
      const key = findingKey(finding)
      const recorded = entries[key]
      if (recorded === undefined || (typeof finding.value === 'number' && finding.value > recorded)) {
        entries[key] = finding.value
      }
    }
  }
  return {
    version: 1,
    note: 'AST-measured: lines>80, function nesting>4, cognitive>15; trend-only, calibrate against sonarjs before gate.',
    entries
  }
}

export function loadBaseline(absolutePath = BASELINE_PATH) {
  let raw
  try {
    raw = readFileSync(absolutePath, 'utf8')
  } catch {
    throw new Error(`BASELINE_MISSING:${absolutePath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`BASELINE_INVALID:${absolutePath}`)
  }
  if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
    throw new Error(`BASELINE_INVALID:${absolutePath}`)
  }
  return parsed
}

export function scanOrganizationViolations(files, baseline) {
  const violations = []
  for (const file of files) {
    for (const finding of measureFunctions(file)) {
      const recorded = baseline.entries[findingKey(finding)]
      if (finding.rule === 'exemption') {
        if (recorded === undefined) {
          violations.push({
            path: finding.path,
            line: finding.line,
            rule: 'unregistered-exemption',
            detail: finding.value
          })
        }
        continue
      }
      if (recorded === undefined || finding.value > recorded) {
        violations.push({
          path: finding.path,
          line: finding.line,
          rule: finding.rule,
          value: finding.value,
          recorded
        })
      }
    }
  }
  return violations.sort(compareViolations)
}

function discoverOrganizationFiles() {
  return loadFiles(discoverFiles({ roots: ORGANIZATION_ROOTS, extensions: ORGANIZATION_EXTENSIONS }))
}

function describeViolation(violation) {
  const value = violation.rule === 'unregistered-exemption' ? violation.detail : violation.value
  const recorded = violation.recorded === undefined ? 'none' : violation.recorded
  return `${violation.path}:${violation.line} ${violation.rule} value=${value} baseline=${recorded}`
}

function runCli() {
  if (process.argv.includes('--generate')) {
    const baseline = buildBaseline(discoverOrganizationFiles())
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    console.log(
      `baseline written: scripts/style-baseline.json (${Object.keys(baseline.entries).length} entries)`
    )
    return
  }
  let baseline
  try {
    baseline = loadBaseline()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
    return
  }
  const violations = scanOrganizationViolations(discoverOrganizationFiles(), baseline)
  for (const violation of violations) console.log(describeViolation(violation))
  console.log(`${violations.length} violation(s)`)
  process.exitCode = exitCodeForViolations(violations)
}

if (isDirectRun(import.meta.url)) runCli()
