import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { scanModuleBoundaries } from './check-module-boundaries.mjs'

test('rejects wildcard exports from a public component barrel', () => {
  const source = "export * from './Button'"

  assert.deepEqual(
    scanModuleBoundaries([
      { path: 'apps/desktop/src/renderer/studio/components/index.ts', content: source }
    ]).map(({ rule }) => rule),
    ['barrel-export-star']
  )
})

test('rejects an undocumented public component export', () => {
  const source = "export { Button } from './Button'"

  assert.deepEqual(
    scanModuleBoundaries([
      { path: 'apps/desktop/src/renderer/studio/components/index.ts', content: source }
    ]).map(({ rule }) => rule),
    ['barrel-missing-jsdoc']
  )
})

test('accepts a documented public component export', () => {
  const source = ['/** 提交或取消当前操作。 */', "export { Button } from './Button'"].join('\n')

  assert.deepEqual(
    scanModuleBoundaries([{ path: 'apps/desktop/src/renderer/studio/components/index.ts', content: source }]),
    []
  )
})

test('rejects deep imports that bypass a public module barrel', () => {
  const source = "import { Button } from '@studio/components/Button'"

  assert.deepEqual(
    scanModuleBoundaries([
      { path: 'apps/desktop/src/renderer/studio/routes/ExamplePage.tsx', content: source }
    ]).map(({ rule }) => rule),
    ['barrel-deep-import']
  )
})

test('rejects renderer imports from Electron main or preload', () => {
  const source = "import { mountModel } from '@renderer/shared'"

  assert.deepEqual(
    scanModuleBoundaries([{ path: 'apps/desktop/src/preload/index.ts', content: source }]).map(
      ({ rule }) => rule
    ),
    ['process-boundary']
  )
})

test('rejects relative renderer imports from Electron preload', () => {
  const source = "import { mountModel } from '../renderer/shared/live2d-stage'"

  assert.deepEqual(
    scanModuleBoundaries([{ path: 'apps/desktop/src/preload/index.ts', content: source }]).map(
      ({ rule }) => rule
    ),
    ['process-boundary']
  )
})

test('rejects relative imports that cross a Studio module boundary', () => {
  const source = "import { StudioError } from '../components/StudioError'"

  assert.deepEqual(
    scanModuleBoundaries([
      { path: 'apps/desktop/src/renderer/studio/routes/ExamplePage.tsx', content: source }
    ]).map(({ rule }) => rule),
    ['barrel-relative-import']
  )
})

test('rejects the retired design-system package name', () => {
  const source = "import { Button } from '@agent2live/design-system'"

  assert.deepEqual(
    scanModuleBoundaries([
      { path: 'apps/desktop/src/renderer/studio/routes/ExamplePage.tsx', content: source }
    ]).map(({ rule }) => rule),
    ['legacy-ui-package']
  )
})

test('rejects Studio composition exports from the UI Kit root', () => {
  const source = "export { WorkbenchLayout } from './components/layout'"

  assert.deepEqual(
    scanModuleBoundaries([{ path: 'packages/ui-kit/src/index.ts', content: source }]).map(({ rule }) => rule),
    ['ui-kit-semantic-export']
  )
})

test('keeps NotificationProvider in the UI Kit feedback surface', () => {
  const source = readFileSync('packages/ui-kit/src/components/feedback/index.ts', 'utf8')
  assert.match(source, /NotificationProvider/)
})

test('rejects a deep cross-domain server import', () => {
  const source = "import { PromptService } from '../../prompt/services/prompt-drafts'"
  const path = 'apps/server/src/domains/artwork/services/agent-service.ts'
  assert.deepEqual(
    scanModuleBoundaries([{ path, content: source }]).map(({ rule }) => rule),
    ['server-domain-internal-import']
  )
})

test('accepts a cross-domain server import through its index', () => {
  const source = "import { PromptDraftService } from '../../prompt'"
  const path = 'apps/server/src/domains/artwork/services/agent-service.ts'
  assert.deepEqual(scanModuleBoundaries([{ path, content: source }]), [])
})

test('rejects platform code importing a domain', () => {
  const source = "import { CharacterService } from '../../domains/character'"
  const path = 'apps/server/src/platform/services/audit.ts'
  assert.deepEqual(
    scanModuleBoundaries([{ path, content: source }]).map(({ rule }) => rule),
    ['server-platform-domain-import']
  )
})

test('rejects domain code importing the app layer', () => {
  const source = "import { Services } from '../../../app/container'"
  const path = 'apps/server/src/domains/character/services/characters.ts'
  assert.deepEqual(
    scanModuleBoundaries([{ path, content: source }]).map(({ rule }) => rule),
    ['server-domain-app-import']
  )
})

test('rejects non-domain server code importing domain internals', () => {
  const source = "import { characters } from '../../domains/character/services/characters'"
  const path = 'apps/server/src/application/agent/workflow.ts'
  assert.deepEqual(
    scanModuleBoundaries([{ path, content: source }]).map(({ rule }) => rule),
    ['server-domain-boundary']
  )
})

test('keeps contracts and sandbox-runtime independent of the application and agent runtime', () => {
  const files = [
    {
      path: 'packages/contracts/src/agent/example.ts',
      content: "export { Tool } from '@agent2live/agent-runtime'"
    },
    {
      path: 'packages/sandbox-runtime/src/example.ts',
      content: "import { run } from '../../../apps/server/src/app/container'"
    },
    {
      path: 'packages/agent-runtime/src/example.ts',
      content: "import { Tool } from '@agent2live/sandbox-runtime'"
    }
  ]
  assert.deepEqual(
    scanModuleBoundaries(files).map(({ rule }) => rule),
    ['runtime-package-dependency', 'runtime-package-dependency', 'runtime-package-dependency']
  )
})

test('rejects production imports of agent-runtime internals while permitting explicit test coverage', () => {
  const source = "import { createToolRegistry } from '../../../../packages/agent-runtime/src/tools/registry'"
  assert.deepEqual(
    scanModuleBoundaries([
      {
        path: 'apps/server/src/example.ts',
        content: "import { createToolRegistry } from '@agent2live/agent-runtime/tools/registry'"
      }
    ]).map(({ rule }) => rule),
    ['agent-runtime-deep-import']
  )
  // Relative paths are normalized against the importing file.
  const relative = source.replace('../../../../packages', '../../../packages')
  assert.deepEqual(
    scanModuleBoundaries([{ path: 'apps/server/src/example.ts', content: relative }]).map(({ rule }) => rule),
    ['agent-runtime-deep-import']
  )
  assert.deepEqual(scanModuleBoundaries([{ path: 'apps/server/src/example.test.ts', content: relative }]), [])
})
