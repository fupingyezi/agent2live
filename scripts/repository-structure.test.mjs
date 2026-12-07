import assert from 'node:assert/strict'
import test from 'node:test'

import { scanRepositoryStructure } from './check-repository-structure.mjs'

function file(path) {
  return { path, content: '' }
}

test('rejects files under the repository-level routes directory', () => {
  assert.deepEqual(scanRepositoryStructure([file('apps/server/src/routes/characters.ts')]), [
    { path: 'apps/server/src/routes/characters.ts', rule: 'server-routes-directory' }
  ])
})

test('rejects files under the repository-level services directory', () => {
  assert.deepEqual(scanRepositoryStructure([file('apps/server/src/services/characters.ts')]), [
    { path: 'apps/server/src/services/characters.ts', rule: 'server-services-directory' }
  ])
})

test('rejects files under the flat live2d directory', () => {
  assert.deepEqual(scanRepositoryStructure([file('apps/server/src/live2d/ai.ts')]), [
    { path: 'apps/server/src/live2d/ai.ts', rule: 'server-live2d-directory' }
  ])
})

test('rejects test files at the server tests root', () => {
  assert.deepEqual(scanRepositoryStructure([file('apps/server/tests/wiring.test.ts')]), [
    { path: 'apps/server/tests/wiring.test.ts', rule: 'tests-root-test-file' }
  ])
})

test('rejects flat contract modules beside the contracts entry', () => {
  assert.deepEqual(scanRepositoryStructure([file('packages/contracts/src/prompt.ts')]), [
    { path: 'packages/contracts/src/prompt.ts', rule: 'contracts-flat-file' }
  ])
  assert.deepEqual(scanRepositoryStructure([file('packages/contracts/src/index.ts')]), [])
})

test('rejects a domain without a public index entry', () => {
  assert.deepEqual(
    scanRepositoryStructure([file('apps/server/src/domains/character/services/characters.ts')]),
    [{ path: 'apps/server/src/domains/character/index.ts', rule: 'domain-index-missing' }]
  )
})

test('accepts a domain public index entry', () => {
  assert.deepEqual(
    scanRepositoryStructure([
      file('apps/server/src/domains/character/index.ts'),
      file('apps/server/src/domains/character/services/characters.ts')
    ]),
    []
  )
})

test('accepts integration tests grouped by domain', () => {
  assert.deepEqual(
    scanRepositoryStructure([file('apps/server/tests/integration/live2d/live2d-api.test.ts')]),
    []
  )
})

test('accepts tests and helpers that live below the tests root', () => {
  assert.deepEqual(
    scanRepositoryStructure([
      file('apps/server/tests/helpers/app.ts'),
      file('apps/server/tests/fixtures/spec.ts'),
      file('apps/server/tests/integration/platform/db.test.ts')
    ]),
    []
  )
})

test('accepts domain-internal routes and services', () => {
  assert.deepEqual(
    scanRepositoryStructure([
      file('apps/server/src/domains/live2d/index.ts'),
      file('apps/server/src/domains/live2d/routes/projects.ts'),
      file('apps/server/src/domains/live2d/services/builds.ts'),
      file('apps/server/src/platform/routes/jobs.ts'),
      file('apps/server/src/platform/services/blobs.ts')
    ]),
    []
  )
})
