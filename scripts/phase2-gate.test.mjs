import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CUBISM_CORE_PATH,
  E2E_SPEC,
  GOLDEN_MODEL_ENV,
  PHASE2_CHECKS,
  inspectE2EPrerequisites,
  runPhase2Gate,
  sanitizeOutputTail,
  scanClaimSources,
  verifyPackagedSkillArtifact
} from './phase2-gate.mjs'
import { BUNDLED_SKILL_VERSION } from './package-desktop-checks.mjs'

const PASSING_E2E_STATS = Object.freeze({ expected: 1, unexpected: 0, skipped: 0, flaky: 0 })

function fakeOutcome(check, override = {}) {
  const base =
    check.id === 'live2d-workbench-e2e'
      ? {
          exitCode: 0,
          durationMs: 5,
          tail: '1 passed (1.0s)',
          stats: { ...PASSING_E2E_STATS }
        }
      : { exitCode: 0, durationMs: 5, tail: `${check.command} ok` }
  return { ...base, ...override }
}

function runGate(overrides = {}) {
  const outcomes = overrides.outcomes ?? {}
  const runCommand = overrides.runCommand ?? ((check) => fakeOutcome(check, outcomes[check.id]))
  return runPhase2Gate({
    root: '/fake-root',
    env: { [GOLDEN_MODEL_ENV]: '/fake/models/haru' },
    write: false,
    inspectE2EPrerequisites:
      overrides.inspectE2EPrerequisites ?? (() => ({ ok: true, code: null, message: null })),
    runCommand,
    verifyPackagedSkill:
      overrides.verifyPackagedSkill ??
      ((root) => {
        assert.equal(root, '/fake-root')
        return { ok: true, id: 'psd-layer-canvas-assistant', version: '1.0.0' }
      }),
    inspectClaims: overrides.inspectClaims ?? ((root) => (assert.equal(root, '/fake-root'), [])),
    inspectRepository:
      overrides.inspectRepository ??
      ((root) => {
        assert.equal(root, '/fake-root')
        return { sourceCommit: 'f'.repeat(40), dirty: true }
      }),
    now: new Date('2026-11-29T00:00:00.000Z')
  })
}

test('targets only the workbench spec for the E2E check', () => {
  const e2e = PHASE2_CHECKS.find((entry) => entry.id === 'live2d-workbench-e2e')
  assert.ok(e2e.args.includes(E2E_SPEC))
  assert.equal(e2e.args.includes('--'), false)
})

test('passes only when every required check passes, and records a dirty worktree without blocking', () => {
  const result = runGate()
  assert.equal(result.status, 'pass')
  assert.equal(result.exitCode, 0)
  assert.equal(result.dirty, true)
  assert.equal(result.sourceCommit, 'f'.repeat(40))
  assert.equal(result.checks.length, PHASE2_CHECKS.length)
  assert.ok(result.checks.every((entry) => entry.status === 'pass'))
  assert.deepEqual(result.reasons, [])
  assert.equal(result.claims.status, 'pass')
  assert.equal(result.packagedSkill.status, 'pass')
})

test('fails when any required check fails', () => {
  const result = runGate({ outcomes: { typecheck: { exitCode: 1, tail: 'TS2345' } } })
  assert.equal(result.status, 'fail')
  assert.equal(result.exitCode, 1)
  const check = result.checks.find((entry) => entry.id === 'typecheck')
  assert.equal(check.status, 'fail')
  assert.ok(result.reasons.some((reason) => reason.code === 'TYPECHECK_FAILED'))
})

test('blocks when the golden model fixture is missing and never runs the E2E', () => {
  let e2eRan = false
  const result = runGate({
    inspectE2EPrerequisites: () => ({
      ok: false,
      code: 'GOLDEN_MODEL_DIR_MISSING',
      message: `${GOLDEN_MODEL_ENV} is not set`
    }),
    runCommand: (check) => {
      if (check.id === 'live2d-workbench-e2e') e2eRan = true
      return fakeOutcome(check)
    }
  })
  assert.equal(result.status, 'blocked')
  assert.equal(result.exitCode, 2)
  assert.equal(e2eRan, false)
  const check = result.checks.find((entry) => entry.id === 'live2d-workbench-e2e')
  assert.equal(check.status, 'blocked')
  assert.equal(check.reason, 'GOLDEN_MODEL_DIR_MISSING')
  assert.ok(result.reasons.some((reason) => reason.code === 'GOLDEN_MODEL_DIR_MISSING'))
})

test('blocks when Playwright reports skipped tests even with a zero exit code', () => {
  const result = runGate({
    outcomes: {
      'live2d-workbench-e2e': {
        exitCode: 0,
        tail: '1 skipped',
        stats: { expected: 0, unexpected: 0, skipped: 1, flaky: 0 }
      }
    }
  })
  assert.equal(result.status, 'blocked')
  const check = result.checks.find((entry) => entry.id === 'live2d-workbench-e2e')
  assert.equal(check.reason, 'E2E_SKIPPED')
  assert.ok(result.reasons.some((reason) => reason.code === 'E2E_SKIPPED'))
})

test('fails when evidence claims handed_off, Pet loading, or legacy version creation', () => {
  const findings = scanClaimSources([
    { file: E2E_SPEC, content: 'expect(version.stage).toBe("handoff_ready")' },
    { file: 'e2e/helpers/live2d.ts', content: 'const rendered = true' }
  ])
  assert.deepEqual(findings, [])

  const prohibited = scanClaimSources([
    { file: E2E_SPEC, content: 'expect(version.stage).toBe("handed_off")' },
    { file: 'e2e/helpers/live2d.ts', content: 'const petLoaded = true' },
    {
      file: 'apps/server/src/live2d/legacy.ts',
      content: 'createLayerSpecVersion()\ncreateRigPlanVersion()'
    },
    {
      file: 'apps/server/migrations/0002_legacy.sql',
      content: 'create table layer_spec_versions (id text);\ncreate table rig_plan_versions (id text);'
    }
  ])
  assert.deepEqual([...new Set(prohibited.map((finding) => finding.rule))].sort(), [
    'handed-off-claim',
    'legacy-layer-spec-version',
    'legacy-rig-plan-version',
    'pet-loaded-claim'
  ])

  const result = runGate({ inspectClaims: () => prohibited })
  assert.equal(result.status, 'fail')
  assert.equal(result.claims.status, 'fail')
  assert.ok(result.reasons.some((reason) => reason.code === 'PROHIBITED_EVIDENCE_CLAIM'))
})

test('fails when check:agent-runtime reports a second harness or a direct provider call', () => {
  const result = runGate({
    outcomes: {
      'agent-runtime': {
        exitCode: 1,
        tail: [
          'single-harness apps/server/src/application/agent/adapter.ts:10 AgentHarness 只能在 application/agent/adapter.ts 构造一次',
          'single-harness apps/server/src/live2d/ai.ts:20 AgentHarness 只能在 application/agent/adapter.ts 构造一次',
          'provider-generate apps/server/src/services/generations.ts:30 业务代码不得直接调用 provider.generate'
        ].join('\n')
      }
    }
  })
  assert.equal(result.status, 'fail')
  assert.equal(result.checks.find((entry) => entry.id === 'agent-runtime').status, 'fail')
  assert.ok(result.reasons.some((reason) => reason.code === 'AGENT_RUNTIME_FAILED'))
})

test('fails when the packaged server is missing the versioned Layer Skill', () => {
  const result = runGate({
    verifyPackagedSkill: () => ({
      ok: false,
      reason: 'PACKAGED_SKILL_MANIFEST_MISSING:skills/psd-layer-canvas-assistant/manifest.json'
    })
  })
  assert.equal(result.status, 'fail')
  assert.equal(result.packagedSkill.status, 'fail')
  assert.ok(result.reasons.some((reason) => reason.code.startsWith('PACKAGED_SKILL_MANIFEST_MISSING')))
})

test('treats missing Cubism Core, build output, or golden fixture as blocked prerequisites', () => {
  const root = mkdtempSync(join(tmpdir(), 'phase2-gate-test-'))
  try {
    assert.equal(inspectE2EPrerequisites({ root, env: {} }).code, 'CUBISM_CORE_MISSING')
    mkdirSync(join(root, CUBISM_CORE_PATH, '..'), { recursive: true })
    writeFileSync(join(root, CUBISM_CORE_PATH), '// core')
    mkdirSync(join(root, 'apps/desktop/out/main'), { recursive: true })
    writeFileSync(join(root, 'apps/desktop/out/main/index.js'), '// main')
    mkdirSync(join(root, 'apps/server/dist'), { recursive: true })
    writeFileSync(join(root, 'apps/server/dist/index.cjs'), '// server')
    assert.equal(inspectE2EPrerequisites({ root, env: {} }).code, 'GOLDEN_MODEL_DIR_MISSING')

    const models = join(root, 'models')
    mkdirSync(models, { recursive: true })
    writeFileSync(join(models, 'model.model3.json'), '{"Version":3}')
    assert.equal(
      inspectE2EPrerequisites({ root, env: { [GOLDEN_MODEL_ENV]: models } }).code,
      'GOLDEN_MODEL_DIR_INVALID'
    )
    writeFileSync(join(models, 'model.moc3'), Buffer.from('moc3'))
    assert.equal(inspectE2EPrerequisites({ root, env: { [GOLDEN_MODEL_ENV]: models } }).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing packaged skill manifest fails artifact verification', () => {
  const root = mkdtempSync(join(tmpdir(), 'phase2-gate-pack-'))
  try {
    const skillRoot = join(
      root,
      'apps/desktop/release/mac-arm64/agent2live.app/Contents/Resources/server/skills/psd-layer-canvas-assistant'
    )
    mkdirSync(skillRoot, { recursive: true })
    writeFileSync(join(skillRoot, 'instructions.md'), '# Layer assistant')
    const missing = verifyPackagedSkillArtifact(root)
    assert.equal(missing.ok, false)
    assert.match(missing.reason, /PACKAGED_SKILL_MANIFEST_MISSING/)

    writeFileSync(
      join(skillRoot, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 'skill-manifest/1',
        id: 'psd-layer-canvas-assistant',
        version: BUNDLED_SKILL_VERSION,
        references: [],
        resources: []
      })
    )
    const present = verifyPackagedSkillArtifact(root)
    assert.equal(present.ok, true)
    assert.equal(present.version, BUNDLED_SKILL_VERSION)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sanitizes repository paths, user names, and bearer tokens from evidence tails', () => {
  const tail = sanitizeOutputTail(
    [
      '/Users/alice/src/agent2live/apps/server/src/index.ts failed',
      'authorization: Bearer super-secret-token',
      'https://example.test/?token=abc123'
    ].join('\n'),
    { root: '/Users/alice/src/agent2live', home: '/Users/alice' }
  )
  assert.doesNotMatch(tail, /alice/)
  assert.doesNotMatch(tail, /super-secret-token/)
  assert.doesNotMatch(tail, /abc123/)
  assert.match(tail, /<repo>/)
  assert.match(tail, /Bearer <redacted>/)
})
