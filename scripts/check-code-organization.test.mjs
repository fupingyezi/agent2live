import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

import {
  cognitiveComplexity,
  findingKey,
  loadBaseline,
  measureFunctions,
  scanOrganizationViolations
} from './check-code-organization.mjs'

function fileOf(path, content) {
  return { path, content }
}

function firstFunction(content) {
  const sourceFile = ts.createSourceFile('sample.ts', content, ts.ScriptTarget.Latest, true)
  let found = null
  const visit = (node) => {
    if (
      !found &&
      (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))
    ) {
      found = node
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function longFunction(name = 'foo', extraLines = 90) {
  return [
    'function ' + name + '() {',
    ...Array.from({ length: extraLines }, (_, i) => `  const v${i} = ${i}`),
    '}'
  ].join('\n')
}

test('cognitive complexity adds nesting penalty only to nested structures', () => {
  const parallel = firstFunction(
    'function f(a,b,c,d) { if (a) return 1; if (b) return 2; if (c) return 3; if (d) return 4 }'
  )
  const nested = firstFunction('function f(a,b,c) { if (a) { if (b) { if (c) return 1 } } }')
  assert.equal(cognitiveComplexity(parallel), 4)
  assert.equal(cognitiveComplexity(nested), 6)
})

test('accepts a metric already recorded in the baseline', () => {
  const file = fileOf('sample.ts', longFunction())
  const findings = measureFunctions(file)
  const key = findingKey(findings.find((entry) => entry.rule === 'function-lines'))
  assert.deepEqual(scanOrganizationViolations([file], { version: 1, entries: { [key]: 200 } }), [])
})

test('anonymous function keys stay stable when unrelated lines shift', () => {
  const body = Array.from({ length: 90 }, (_, i) => `  const v${i} = ${i}`).join('\n')
  const before = fileOf('sample.ts', `run(() => {\n${body}\n})`)
  const after = fileOf('sample.ts', `${'\n'.repeat(10)}run(() => {\n${body}\n})`)
  const keyOf = (file) => findingKey(measureFunctions(file).find((entry) => entry.rule === 'function-lines'))
  assert.equal(keyOf(after), keyOf(before))
  assert.doesNotMatch(keyOf(before), /<anonymous:\d+>/)
})

test('reports a metric that grows beyond the recorded baseline', () => {
  const file = fileOf('sample.ts', longFunction())
  const findings = measureFunctions(file)
  const key = findingKey(findings.find((entry) => entry.rule === 'function-lines'))
  const violations = scanOrganizationViolations([file], { version: 1, entries: { [key]: 50 } })
  assert.equal(violations.length, 1)
  assert.match(violations[0].rule, /function-lines/)
  assert.equal(violations[0].value, findings[0].value)
  assert.equal(violations[0].recorded, 50)
})

test('fails closed when the baseline is missing or corrupt', () => {
  const directory = mkdtempSync(join(tmpdir(), 'org-baseline-'))
  try {
    assert.throws(() => loadBaseline(join(directory, 'none.json')), /BASELINE_MISSING/)
    writeFileSync(join(directory, 'bad.json'), '{not json')
    assert.throws(() => loadBaseline(join(directory, 'bad.json')), /BASELINE_INVALID/)
    writeFileSync(join(directory, 'wrong.json'), '{"version":9,"entries":{}}')
    assert.throws(() => loadBaseline(join(directory, 'wrong.json')), /BASELINE_INVALID/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

function exemptCoordinator() {
  const branches = Array.from({ length: 20 }, (_, i) => `  if (a${i}) return ${i}`)
  const padding = Array.from({ length: 70 }, (_, i) => `  const pad${i} = ${i}`)
  return [
    '// organization-exempt: coordinator — linear orchestration backbone',
    'function flow(a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,a10,a11,a12,a13,a14,a15,a16,a17,a18,a19) {',
    ...branches,
    ...padding,
    '}'
  ].join('\n')
}

test('a reasoned exemption waives line count but not cognitive complexity', () => {
  const file = fileOf('sample.ts', exemptCoordinator())
  const findings = measureFunctions(file)
  assert.equal(
    findings.some((entry) => entry.rule === 'function-lines'),
    false
  )
  const cognitive = findings.find((entry) => entry.rule === 'cognitive')
  const exemption = findings.find((entry) => entry.rule === 'exemption')
  assert.ok(cognitive)
  assert.ok(exemption)
  const registered = {
    [findingKey(cognitive)]: cognitive.value,
    [findingKey(exemption)]: exemption.value
  }
  assert.deepEqual(scanOrganizationViolations([file], { version: 1, entries: registered }), [])
  const violations = scanOrganizationViolations([file], {
    version: 1,
    entries: { ...registered, [findingKey(cognitive)]: cognitive.value - 1 }
  })
  assert.equal(violations.length, 1)
  assert.match(violations[0].rule, /cognitive/)
})

test('reports an unregistered exemption even when its reason is present', () => {
  const file = fileOf('sample.ts', exemptCoordinator())
  const violations = scanOrganizationViolations([file], { version: 1, entries: {} })
  assert.equal(
    violations.some((entry) => entry.rule === 'unregistered-exemption'),
    true
  )
})

test('treats an exemption without a reason as a plain long function', () => {
  const source = ['// organization-exempt: coordinator —', ...longFunction('foo').split('\n')].join('\n')
  const file = fileOf('sample.ts', source)
  const findings = measureFunctions(file)
  assert.equal(
    findings.some((entry) => entry.rule === 'exemption'),
    false
  )
  const violations = scanOrganizationViolations([file], { version: 1, entries: {} })
  assert.equal(
    violations.some((entry) => entry.rule === 'function-lines'),
    true
  )
})

test('reports deep function nesting even on an exempted coordinator', () => {
  const source = [
    '// organization-exempt: coordinator — linear orchestration backbone',
    'function outer() {',
    '  function a() {',
    '    function b() {',
    '      function c() {',
    '        function d() { return 1 }',
    '        return d()',
    '      }',
    '      return c()',
    '    }',
    '    return b()',
    '  }',
    '  return a()',
    '}'
  ].join('\n')
  const file = fileOf('sample.ts', source)
  const findings = measureFunctions(file)
  const deep = findings.find((entry) => entry.rule === 'nested-functions' && entry.value === 5)
  assert.ok(deep)
  const violations = scanOrganizationViolations([file], {
    version: 1,
    entries: { [`sample.ts:outer:exemption`]: 'linear orchestration backbone' }
  })
  assert.equal(
    violations.some((entry) => entry.rule === 'nested-functions' && entry.value === 5),
    true
  )
})
