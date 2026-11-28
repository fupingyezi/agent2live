import { test } from 'node:test'
import assert from 'node:assert/strict'

import { findStaleAllowlist, scanSource } from './check-agent-runtime-usage.mjs'

test('flags a direct provider registry import outside the allowlist', () => {
  const violations = scanSource(
    'apps/server/src/services/new-thing.ts',
    "import type { ProviderRegistry } from './provider-registry'"
  )
  assert.equal(violations.length, 1)
  assert.match(violations[0].file, /new-thing\.ts/)
})

test('allows the registry implementation itself', () => {
  assert.deepEqual(
    scanSource('apps/server/src/services/provider-registry.ts', 'export class ProviderRegistry {}'),
    []
  )
})

test('allows the harness provider gateway', () => {
  assert.deepEqual(
    scanSource(
      'apps/server/src/agent/gateway-provider.ts',
      "import type { ProviderRegistry } from '../services/provider-registry'"
    ),
    []
  )
})

test('ignores files without provider references', () => {
  assert.deepEqual(scanSource('apps/server/src/services/projects.ts', 'export const x = 1'), [])
})

test('reports the line number and trimmed text of each reference', () => {
  const source = [
    'export const x = 1',
    "  import type { ProviderRegistry } from './provider-registry'",
    'const y = 2'
  ].join('\n')

  assert.deepEqual(scanSource('apps/server/src/services/new-thing.ts', source), [
    {
      file: 'apps/server/src/services/new-thing.ts',
      line: 2,
      text: "import type { ProviderRegistry } from './provider-registry'"
    }
  ])
})

test('flags a bare provider registry type reference', () => {
  const violations = scanSource(
    'apps/server/src/services/new-thing.ts',
    'type Surface = Pick<ProviderRegistry, "chat">'
  )

  assert.equal(violations.length, 1)
})

test('flags a provider registry import whose binding never names ProviderRegistry', () => {
  const violations = scanSource(
    'apps/server/src/services/new-thing.ts',
    "import type { ProviderSurface } from '../../services/provider-registry'"
  )

  assert.equal(violations.length, 1)
})

test('does not map a path outside the scan root onto an allowlist entry', () => {
  const violations = scanSource(
    'packages/other/apps/server/src/services/provider-registry.ts',
    'export class ProviderRegistry {}'
  )

  assert.equal(violations.length, 1)
})

test('allows the legacy services that still call providers directly', () => {
  const files = [
    'apps/server/src/services/prompt-suggestions.ts',
    'apps/server/src/services/prompt-sync.ts',
    'apps/server/src/services/generations.ts'
  ]

  for (const file of files) {
    assert.deepEqual(
      scanSource(file, "import type { ProviderRegistry } from './provider-registry'"),
      [],
      file
    )
  }
})

test('allows the harness adapter test to type its mocked registry', () => {
  assert.deepEqual(
    scanSource(
      'apps/server/src/agent/adapter.test.ts',
      "import type { ProviderRegistry } from '../services/provider-registry'"
    ),
    []
  )
})

test('allows the sweep test to type its mocked registry', () => {
  assert.deepEqual(
    scanSource(
      'apps/server/src/agent/sweep.test.ts',
      "import type { ProviderRegistry } from '../services/provider-registry'"
    ),
    []
  )
})

test('reports allowlist entries whose files are absent from the scan', () => {
  const stale = findStaleAllowlist(
    ['apps/server/src/services/provider-registry.ts'],
    ['services/provider-registry.ts', 'services/removed-service.ts']
  )

  assert.deepEqual(stale, ['services/removed-service.ts'])
})
