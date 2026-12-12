import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

import { RULES, formatViolation, scanAll, scanFile, validateAllowlist } from './check-agent-runtime-usage.mjs'

const scriptPath = fileURLToPath(new URL('./check-agent-runtime-usage.mjs', import.meta.url))

function ruleIds(hits) {
  return hits.map((hit) => hit.rule)
}

function demoRule(allow) {
  return { id: 'demo', files: ['apps/server/src/**'], allow }
}

const SLOW_SCAN_MS = 2_000

function timedScan(source) {
  const started = performance.now()
  const hits = scanFile('apps/server/src/services/x.ts', source)
  return { hits, elapsed: performance.now() - started }
}

test('single-harness rejects a second construction point', () => {
  const hits = scanFile('apps/server/src/services/evil.ts', 'const h = createAgentHarness({})')

  assert.deepEqual(ruleIds(hits), ['single-harness'])
})

test('single-harness allows the harness adapter', () => {
  assert.deepEqual(scanFile('apps/server/src/application/agent/adapter.ts', 'createAgentHarness({})'), [])
})

test('single-harness rejects an aliased harness binding', () => {
  const source = [
    "import { createAgentHarness as make } from '@agent2live/agent-runtime'",
    'const harness = make({})'
  ].join('\n')
  const hits = scanFile('apps/server/src/services/evil.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-harness'])
  assert.equal(hits[0].line, 1)
})

test('single-harness rejects a rebound harness reference', () => {
  const source = ['const make = createAgentHarness', 'const harness = make({})'].join('\n')
  const hits = scanFile('apps/server/src/services/evil.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-harness'])
  assert.equal(hits[0].line, 1)
})

test('single-harness exempts test files', () => {
  assert.deepEqual(
    scanFile('apps/server/src/application/agent/__tests__/routes.test.ts', 'createAgentHarness({})'),
    []
  )
  assert.deepEqual(
    scanFile('apps/server/src/application/agent/__tests__/helpers.ts', 'createAgentHarness({})'),
    []
  )
})

test('single-loop rejects a business import of runLoop from the barrel', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import { runLoop } from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a multi-line barrel import of createChunkEmitter', () => {
  const source = [
    'import {',
    '  createChunkEmitter,',
    '  type Clock',
    "} from '@agent2live/agent-runtime'"
  ].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('single-loop parses a commented multiline import', () => {
  const source = ['import {', '  // why', '  runLoop', "} from '@agent2live/agent-runtime'"].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 3)
})

test('single-loop parses a binding comment containing a closing brace', () => {
  const source = [
    'import {',
    '  // the } in this comment must not close the binding list',
    '  createChunkEmitter',
    "} from '@agent2live/agent-runtime'"
  ].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 3)
})

test('single-loop parses an import without whitespace before from', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "import{runLoop}from '@agent2live/agent-runtime'")

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a deep loop engine import', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "import { runLoop } from '../../loop/engine'")

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop does not flag other agent-runtime imports', () => {
  assert.deepEqual(
    scanFile(
      'apps/server/src/services/x.ts',
      "import { AgentRuntimeError, type Clock } from '@agent2live/agent-runtime'"
    ),
    []
  )
})

test('single-loop allows the startup sweep that appends through the chained emitter', () => {
  const source = [
    'import {',
    '  AgentRuntimeError,',
    '  createChunkEmitter,',
    "} from '@agent2live/agent-runtime'"
  ].join('\n')

  assert.deepEqual(scanFile('apps/server/src/application/agent/sweep.ts', source), [])
})

test('single-loop allows the agent-runtime implementation package', () => {
  assert.deepEqual(
    scanFile('packages/agent-runtime/src/harness/harness.ts', "import { runLoop } from '../loop/engine'"),
    []
  )
})

test('single-loop rejects a re-export of runLoop', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "export { runLoop } from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a multi-line type re-export of LoopEngine', () => {
  const source = ['export type {', '  LoopEngine', "} from '@agent2live/agent-runtime'"].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('single-loop rejects a star re-export of the runtime barrel', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "export * from '@agent2live/agent-runtime'")

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a dynamic agent-runtime import', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "const runtime = await import('@agent2live/agent-runtime')"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a dynamic loop engine import', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "const loop = await import('../loop/engine')")

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a namespace import of the runtime barrel', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import * as runtime from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a namespace import of a loop engine deep path', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "import * as loop from '../loop/engine'")

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop ignores namespace imports of unrelated modules', () => {
  assert.deepEqual(scanFile('apps/server/src/services/x.ts', "import * as path from 'node:path'"), [])
})

test('single-loop rejects a default plus namespace import', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import runtime, * as ns from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop parses a comment between from and the module specifier', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import { runLoop } from /*c*/ '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop rejects a star-as re-export of the runtime barrel', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "export * as runtime from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['single-loop'])
})

test('single-loop sees imports after quote and slash-star regex literals', () => {
  for (const literal of [`/['"]/`, `/[/*]/`]) {
    const source = `const q = ${literal}\nimport { runLoop } from '@agent2live/agent-runtime'`
    const hits = scanFile('apps/server/src/services/x.ts', source)

    assert.deepEqual(ruleIds(hits), ['single-loop'], literal)
    assert.equal(hits[0].line, 2)
  }
})

test('single-loop sees a re-export after a regex literal', () => {
  const source = `const q = /['"]/\nexport { runLoop } from '@agent2live/agent-runtime'`
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('single-loop sees a namespace import after a regex literal', () => {
  const source = `const q = /[/*]/\nimport * as runtime from '@agent2live/agent-runtime'`
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('single-loop sees a dynamic import after a regex literal', () => {
  const source = `const q = /['"]/\nconst runtime = await import('@agent2live/agent-runtime')`
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('provider-classes sees an import after a regex literal', () => {
  const source = `const q = /['"]/\nimport { OpenAIChatProvider } from '@agent2live/providers'`
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['provider-classes'])
  assert.equal(hits[0].line, 2)
})

test('comments containing regex-like quotes are still skipped as comments', () => {
  const source = `/* /['"]/ */\nimport { runLoop } from '@agent2live/agent-runtime'`
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('division does not hide a later loop import', () => {
  const source = `const ratio = a / b\nimport { runLoop } from '@agent2live/agent-runtime'`
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.equal(hits[0].line, 2)
})

test('balanced brace lookalikes scan near-linearly', () => {
  const small = timedScan('import {'.repeat(5_000) + '}'.repeat(5_000))
  const large = timedScan('import {'.repeat(20_000) + '}'.repeat(20_000))

  assert.deepEqual(small.hits, [])
  assert.deepEqual(large.hits, [])
  assert.ok(
    large.elapsed < small.elapsed * 8 + 500,
    `small=${small.elapsed.toFixed(1)}ms large=${large.elapsed.toFixed(1)}ms`
  )
})

test('pathological unclosed line comments scan in bounded time', () => {
  const source = `import {\n${'//x\n'.repeat(20_000)}`
  const { hits, elapsed } = timedScan(source)

  assert.deepEqual(hits, [])
  assert.ok(elapsed < SLOW_SCAN_MS, `scan took ${elapsed}ms`)
})

test('pathological unclosed block comments scan in bounded time', () => {
  const source = `import {${'/* } */'.repeat(20_000)}`
  const { hits, elapsed } = timedScan(source)

  assert.deepEqual(hits, [])
  assert.ok(elapsed < SLOW_SCAN_MS, `scan took ${elapsed}ms`)
})

test('pathological unclosed brace declarations scan in bounded time', () => {
  const source = 'import {'.repeat(5_000)
  const { hits, elapsed } = timedScan(source)

  assert.deepEqual(hits, [])
  assert.ok(elapsed < SLOW_SCAN_MS, `scan took ${elapsed}ms`)
})

test('pathological unterminated strings scan in bounded time', () => {
  const source = `import { ${'"'.repeat(20_000)}`
  const { hits, elapsed } = timedScan(source)

  assert.deepEqual(hits, [])
  assert.ok(elapsed < SLOW_SCAN_MS, `scan took ${elapsed}ms`)
})

test('pathological commented bindings still detect the loop import', () => {
  const source = `import {\n${'//x\n'.repeat(20_000)}runLoop\n} from '@agent2live/agent-runtime'`
  const { hits, elapsed } = timedScan(source)

  assert.deepEqual(ruleIds(hits), ['single-loop'])
  assert.ok(elapsed < SLOW_SCAN_MS, `scan took ${elapsed}ms`)
})

test('single-loop exempts test files', () => {
  assert.deepEqual(
    scanFile(
      'apps/server/src/application/agent/__tests__/restart.test.ts',
      "import { createChunkEmitter } from '@agent2live/agent-runtime'"
    ),
    []
  )
  assert.deepEqual(
    scanFile(
      'apps/server/src/application/agent/__tests__/restart.test.ts',
      "const runtime = await import('@agent2live/agent-runtime')"
    ),
    []
  )
  assert.deepEqual(
    scanFile(
      'apps/server/src/application/agent/__tests__/restart.test.ts',
      "import * as runtime from '@agent2live/agent-runtime'"
    ),
    []
  )
})

test('package-deep-import rejects an agent-runtime src import', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import { runLoop } from '@agent2live/agent-runtime/src/loop/engine'"
  )

  assert.deepEqual(ruleIds(hits), ['package-deep-import', 'single-loop'])
})

test('package-deep-import allows the package root', () => {
  assert.deepEqual(
    scanFile(
      'apps/server/src/services/x.ts',
      "import { AgentRuntimeError } from '@agent2live/agent-runtime'"
    ),
    []
  )
})

test('package-deep-import exempts test files', () => {
  assert.deepEqual(
    scanFile(
      'apps/server/src/services/x.test.ts',
      "import { x } from '@agent2live/agent-runtime/src/harness/harness'"
    ),
    []
  )
})

test('registry-internal rejects tool registry construction in business code', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import { createToolRegistry } from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['registry-internal'])
})

test('registry-internal rejects a tools/registry deep import in business code', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import type { ToolRegistry } from '../../tools/registry'"
  )

  assert.deepEqual(ruleIds(hits), ['registry-internal'])
})

test('registry-internal scans every package source tree', () => {
  const hits = scanFile(
    'packages/contracts/src/x.ts',
    "import { createToolRegistry } from '@agent2live/agent-runtime'"
  )

  assert.deepEqual(ruleIds(hits), ['registry-internal'])
})

test('registry-internal allows the agent-runtime implementation package', () => {
  assert.deepEqual(
    scanFile(
      'packages/agent-runtime/src/harness/harness.ts',
      "import { createToolRegistry } from '../tools/registry'"
    ),
    []
  )
})

test('registry-internal exempts test files', () => {
  assert.deepEqual(
    scanFile(
      'packages/agent-runtime/src/tools/__tests__/registry.test.ts',
      "import { createToolRegistry } from './registry'"
    ),
    []
  )
})

test('provider-classes rejects adapter construction after an import', () => {
  const source = [
    "import { OpenAIChatProvider } from '@agent2live/providers'",
    '',
    'export const create = () => new OpenAIChatProvider({})'
  ].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.ok(hits.length > 0)
  assert.ok(hits.every((hit) => hit.rule === 'provider-classes'))
  assert.ok(hits.some((hit) => hit.line === 3))
})

test('provider-classes rejects adapter construction after a multi-line import', () => {
  const source = [
    'import {',
    '  SeedreamImageProvider,',
    "} from '@agent2live/providers'",
    '',
    'export const create = () => new SeedreamImageProvider({})'
  ].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.ok(hits.length > 0)
  assert.ok(hits.every((hit) => hit.rule === 'provider-classes'))
  assert.ok(hits.some((hit) => hit.line === 5))
})

test('provider-classes rejects an aliased adapter import', () => {
  const source = [
    "import { OpenAIChatProvider as provider } from '@agent2live/providers'",
    'const instance = new provider({})'
  ].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['provider-classes'])
  assert.equal(hits[0].line, 1)
})

test('provider-classes parses a commented multiline import', () => {
  const source = ['import {', '  // why', '  OpenAIChatProvider', "} from '@agent2live/providers'"].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.deepEqual(ruleIds(hits), ['provider-classes'])
  assert.equal(hits[0].line, 3)
})

test('provider-classes parses an import without whitespace before from', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "import{OpenAIChatProvider}from '@agent2live/providers'"
  )

  assert.deepEqual(ruleIds(hits), ['provider-classes'])
})

test('provider-classes rejects a re-exported adapter alias', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "export { SeedreamImageProvider as ImageProvider } from '@agent2live/providers'"
  )

  assert.deepEqual(ruleIds(hits), ['provider-classes'])
})

test('provider-classes rejects a star re-export of the providers package', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "export * from '@agent2live/providers'")

  assert.deepEqual(ruleIds(hits), ['provider-classes'])
})

test('binding rules ignore star re-exports of unrelated modules', () => {
  assert.deepEqual(scanFile('apps/server/src/services/x.ts', "export * from './local'"), [])
})

test('provider-classes rejects exported mock image and art factories', () => {
  for (const name of ['createMockImageProvider', 'createMockArtProvider']) {
    const hits = scanFile('apps/server/src/services/x.ts', `import { ${name} } from '@agent2live/providers'`)

    assert.deepEqual(ruleIds(hits), ['provider-classes'], name)
  }
})

test('provider-classes rejects namespace adapter construction after an import', () => {
  const source = [
    "import * as providers from '@agent2live/providers'",
    'export const create = () => new providers.OpenAIChatProvider({})'
  ].join('\n')
  const hits = scanFile('apps/server/src/services/x.ts', source)

  assert.ok(hits.some((hit) => hit.rule === 'provider-classes' && hit.line === 2))
})

test('provider-classes allows the provider registry itself', () => {
  const source = [
    'import {',
    '  OpenAIChatProvider,',
    '  type ChatProvider',
    "} from '@agent2live/providers'",
    '',
    'export function make(): ChatProvider {',
    '  return new OpenAIChatProvider({})',
    '}'
  ].join('\n')

  assert.deepEqual(scanFile('apps/server/src/domains/provider/services/provider-registry.ts', source), [])
})

test('provider-classes ignores provider type-only imports', () => {
  assert.deepEqual(
    scanFile('apps/server/src/services/x.ts', "import type { ChatProvider } from '@agent2live/providers'"),
    []
  )
})

test('provider-classes exempts test files', () => {
  const source = [
    "import { OpenAIChatProvider } from '@agent2live/providers'",
    'export const create = () => new OpenAIChatProvider({})'
  ].join('\n')

  assert.deepEqual(scanFile('apps/server/src/services/x.test.ts', source), [])
})

test('provider-generate rejects a direct generate call', () => {
  const hits = scanFile('apps/server/src/services/x.ts', 'const r = await provider.generate(input, ctx)')

  assert.deepEqual(ruleIds(hits), ['provider-generate'])
})

test('provider-generate allows only the gateway, probes and Agent tool hosts', () => {
  const files = [
    'apps/server/src/application/agent/gateway-provider.ts',
    'apps/server/src/domains/provider/services/provider-probes.ts',
    'apps/server/src/domains/artwork/agent/agent-tools.ts',
    'apps/server/src/domains/live2d/preparation/ready-art-provider.ts',
    'apps/server/src/domains/live2d/layers/agent-tools.ts'
  ]

  for (const file of files) {
    assert.deepEqual(scanFile(file, 'provider.generate(input, ctx)'), [], file)
  }
})

test('provider-generate rejects migrated artwork business services', () => {
  for (const file of [
    'apps/server/src/services/generations.ts',
    'apps/server/src/services/prompt-suggestions.ts',
    'apps/server/src/services/prompt-sync.ts'
  ]) {
    assert.deepEqual(ruleIds(scanFile(file, 'provider.generate(input, ctx)')), ['provider-generate'], file)
  }
})

test('provider-generate exempts test files', () => {
  assert.deepEqual(scanFile('apps/server/src/services/x.test.ts', 'provider.generate(input, ctx)'), [])
})

test('dynamic-import rejects a provider package import', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "const providers = await import('@agent2live/providers')"
  )

  assert.deepEqual(ruleIds(hits), ['dynamic-import'])
})

test('dynamic-import rejects a provider registry import', () => {
  const hits = scanFile(
    'apps/server/src/services/x.ts',
    "const registry = await import('./domains/provider/services/provider-registry')"
  )

  assert.deepEqual(ruleIds(hits), ['dynamic-import'])
})

test('dynamic-import exempts test files', () => {
  assert.deepEqual(
    scanFile('apps/server/src/services/x.test.ts', "const providers = await import('@agent2live/providers')"),
    []
  )
})

test('provider-fetch rejects a direct fetch in business code', () => {
  const hits = scanFile('apps/server/src/services/x.ts', "const r = await fetch('https://api.example.com')")

  assert.deepEqual(ruleIds(hits), ['provider-fetch'])
})

test('provider-fetch allows the http helpers and the gateway', () => {
  assert.deepEqual(
    scanFile('apps/server/src/platform/http/origin.ts', "const r = await fetch('https://api.example.com')"),
    []
  )
  assert.deepEqual(
    scanFile(
      'apps/server/src/application/agent/gateway-provider.ts',
      "const r = await fetch('https://api.example.com')"
    ),
    []
  )
})

test('provider-fetch allows only the See-through adapter modules', () => {
  for (const file of [
    'apps/server/src/domains/live2d/layers/see-through-hf.ts',
    'apps/server/src/domains/live2d/layers/see-through-worker.ts'
  ]) {
    assert.deepEqual(scanFile(file, "const r = await fetch('https://api.example.com')"), [], file)
  }
  assert.deepEqual(
    ruleIds(
      scanFile(
        'apps/server/src/domains/live2d/layers/see-through-service.ts',
        "fetch('https://api.example.com')"
      )
    ),
    ['provider-fetch']
  )
})

test('provider-fetch exempts test files', () => {
  assert.deepEqual(
    scanFile(
      'apps/server/src/application/agent/__tests__/routes.test.ts',
      "const r = await fetch('http://127.0.0.1')"
    ),
    []
  )
})

test('provider-boundary rejects an unlisted file', () => {
  const hits = scanFile(
    'apps/server/src/services/new-thing.ts',
    "import type { ProviderRegistry } from './provider-registry'"
  )

  assert.deepEqual(ruleIds(hits), ['provider-boundary'])
})

test('provider-boundary rejects an aliased registry import', () => {
  const hits = scanFile(
    'apps/server/src/services/new-thing.ts',
    "import type { ProviderSurface } from '../../domains/provider/services/provider-registry'"
  )

  assert.deepEqual(ruleIds(hits), ['provider-boundary'])
})

test('provider-boundary allows the registry, probes, diagnostics and composition root', () => {
  const files = [
    'apps/server/src/domains/provider/services/provider-registry.ts',
    'apps/server/src/domains/provider/services/provider-probes.ts',
    'apps/server/src/domains/provider/services/provider-diagnostics.ts',
    'apps/server/src/app/container.ts',
    'apps/server/src/application/agent/gateway-provider.ts',
    'apps/server/src/domains/artwork/agent/agent-tools.ts'
  ]

  for (const file of files) {
    assert.deepEqual(scanFile(file, 'ProviderRegistry'), [], file)
  }
})

test('provider-boundary rejects migrated artwork business services', () => {
  for (const file of [
    'apps/server/src/services/prompt-suggestions.ts',
    'apps/server/src/services/prompt-sync.ts',
    'apps/server/src/services/generations.ts'
  ]) {
    assert.deepEqual(ruleIds(scanFile(file, 'ProviderRegistry')), ['provider-boundary'], file)
  }
})

test('provider-boundary allows the adapter and sweep tests to type their mocks', () => {
  for (const file of [
    'apps/server/src/application/agent/__tests__/adapter.test.ts',
    'apps/server/src/application/agent/__tests__/sweep.test.ts'
  ]) {
    assert.deepEqual(scanFile(file, "import type { ProviderRegistry } from '../domains/provider'"), [], file)
  }
})

test('provider-boundary still applies to unlisted test files', () => {
  const hits = scanFile('apps/server/src/services/evil.test.ts', 'type X = ProviderRegistry')

  assert.deepEqual(ruleIds(hits), ['provider-boundary'])
})

test('scanFile ignores files outside every rule scope', () => {
  assert.deepEqual(scanFile('packages/other/src/x.ts', 'ProviderRegistry'), [])
  assert.deepEqual(scanFile('apps/desktop/src/main/index.ts', 'createAgentHarness({})'), [])
})

test('scanFile reports the line and hint of each hit', () => {
  const source = ['const a = 1', 'const h = createAgentHarness({})'].join('\n')
  const hits = scanFile('apps/server/src/services/evil.ts', source)

  assert.deepEqual(hits, [
    {
      rule: 'single-harness',
      file: 'apps/server/src/services/evil.ts',
      line: 2,
      hint: 'AgentHarness 只能在 application/agent/adapter.ts 构造一次'
    }
  ])
})

test('scanAll aggregates hits across files and rules', () => {
  const hits = scanAll([
    {
      file: 'apps/server/src/services/evil.ts',
      source: 'const h = createAgentHarness({})\nconst x = await fetch(url)'
    },
    {
      file: 'apps/server/src/services/other.ts',
      source: 'type X = ProviderRegistry'
    }
  ])

  assert.deepEqual(ruleIds(hits), ['single-harness', 'provider-fetch', 'provider-boundary'])
})

test('validateAllowlist reports an entry whose exact file is not scanned', () => {
  const stale = validateAllowlist(
    ['apps/server/src/domains/provider/services/provider-registry.ts'],
    [
      demoRule([
        'apps/server/src/domains/provider/services/provider-registry.ts',
        'apps/server/src/services/removed-service.ts'
      ])
    ]
  )

  assert.equal(stale.length, 1)
  assert.equal(stale[0].rule, 'stale-allowlist')
  assert.equal(stale[0].file, 'apps/server/src/services/removed-service.ts')
})

test('validateAllowlist keeps a /** entry when any scanned file lives below it', () => {
  assert.deepEqual(
    validateAllowlist(['apps/server/src/http/origin.ts'], [demoRule(['apps/server/src/http/**'])]),
    []
  )
})

test('validateAllowlist reports a /** entry with no scanned file below it', () => {
  const stale = validateAllowlist(['apps/server/src/services/x.ts'], [demoRule(['apps/server/src/http/**'])])

  assert.equal(stale.length, 1)
  assert.equal(stale[0].file, 'apps/server/src/http/**')
})

test('validateAllowlist reports a missing See-through adapter entry as stale', () => {
  const stale = validateAllowlist(
    ['apps/server/src/domains/live2d/layers/see-through-worker.ts'],
    [
      demoRule([
        'apps/server/src/domains/live2d/layers/see-through-worker.ts',
        'apps/server/src/domains/live2d/layers/see-through-hf.ts'
      ])
    ]
  )

  assert.equal(stale.length, 1)
  assert.equal(stale[0].rule, 'stale-allowlist')
  assert.equal(stale[0].file, 'apps/server/src/domains/live2d/layers/see-through-hf.ts')
})

test('validateAllowlist reports an entry outside the rule file scope as not scanned', () => {
  const stale = validateAllowlist(
    ['apps/server/src/application/agent/adapter.ts'],
    [
      {
        id: 'demo',
        files: ['apps/server/src/application/agent/**'],
        allow: ['apps/server/src/domains/provider/services/provider-registry.ts']
      }
    ]
  )

  assert.equal(stale.length, 1)
})

test('the shipped allowlists are internally consistent', () => {
  const scanned = RULES.flatMap((rule) =>
    rule.allow.map((entry) => (entry.endsWith('/**') ? `${entry.slice(0, -3)}/file.ts` : entry))
  )

  assert.deepEqual(validateAllowlist(scanned), [])
})

test('formatViolation prints rule, file:line and hint for source hits', () => {
  const [hit] = scanFile('apps/server/src/services/evil.ts', 'const h = createAgentHarness({})')

  assert.equal(
    formatViolation(hit),
    'single-harness apps/server/src/services/evil.ts:1 AgentHarness 只能在 application/agent/adapter.ts 构造一次'
  )
})

test('formatViolation omits a fabricated line for stale entries', () => {
  const [stale] = validateAllowlist(
    ['apps/server/src/services/x.ts'],
    [demoRule(['apps/server/src/http/**'])]
  )

  assert.equal(
    formatViolation(stale),
    'stale-allowlist apps/server/src/http/** demo 的 allowlist 条目已过期：文件不存在或未纳入扫描'
  )
  assert.doesNotMatch(formatViolation(stale), /:0/)
})

test('CLI reports a rule hit and a stale entry with a non-zero exit', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-runtime-gate-'))
  try {
    const copy = join(root, 'scripts', 'check-agent-runtime-usage.mjs')
    mkdirSync(dirname(copy), { recursive: true })
    writeFileSync(copy, readFileSync(scriptPath, 'utf8'))

    const missingEntry = 'apps/server/src/domains/provider/services/provider-diagnostics.ts'
    for (const rule of RULES) {
      for (const entry of rule.allow) {
        if (entry === missingEntry) continue
        const file = entry.endsWith('/**') ? `${entry.slice(0, -3)}/fixture.ts` : entry
        mkdirSync(dirname(join(root, file)), { recursive: true })
        writeFileSync(join(root, file), '')
      }
    }
    const violationPath = 'apps/server/src/services/gate-probe.ts'
    mkdirSync(dirname(join(root, violationPath)), { recursive: true })
    writeFileSync(join(root, violationPath), 'type X = ProviderRegistry\n')

    const result = spawnSync(process.execPath, [copy], { encoding: 'utf8' })

    assert.equal(result.status, 1)
    assert.match(result.stderr, /^provider-boundary apps\/server\/src\/services\/gate-probe\.ts:1 /m)
    assert.match(
      result.stderr,
      /^stale-allowlist apps\/server\/src\/domains\/provider\/services\/provider-diagnostics\.ts /m
    )
    assert.doesNotMatch(result.stderr, /:0/)
    assert.match(result.stderr, /共 2 处 agent-runtime 使用违规/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
