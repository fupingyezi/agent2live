import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../../../tests/helpers/app'
import { FakeClock } from '../../../platform/services/clock'
import { createPermissionPolicyService, mergePermissionDecisions } from '../permissions'

let fixture: TestDatabase | null = null

afterEach(() => {
  fixture?.db.close()
  fixture = null
})

function setup() {
  fixture = createTestDatabase()
  return {
    ...fixture,
    service: createPermissionPolicyService({
      db: fixture.db,
      clock: new FakeClock(1_700_000_000_000)
    })
  }
}

describe('permission policy service', () => {
  it('exposes the six local capability defaults without account fields', async () => {
    const { service } = setup()
    const policies = await service.list()
    expect(policies.map((policy) => policy.capability).sort()).toEqual([
      'commands',
      'diagnostics',
      'external_apps',
      'files',
      'network',
      'pet'
    ])
    expect(JSON.stringify(policies)).not.toContain('role')
    expect(JSON.stringify(policies)).not.toContain('tenant')
  })

  it('updates one capability and enforces row version', async () => {
    const { service } = setup()
    const updated = await service.update({ capability: 'network', decision: 'allow', options: {} }, 1)
    expect(updated).toMatchObject({
      capability: 'network',
      decision: 'allow',
      rowVersion: 2
    })
    await expect(
      service.update({ capability: 'network', decision: 'deny', options: {} }, 1)
    ).rejects.toMatchObject({ code: 'RESOURCE_STALE' })
  })

  it('reads current decisions synchronously for the runtime policy resolver', async () => {
    const { service } = setup()
    expect(service.decisionOf('network')).toBe('deny')
    await service.update({ capability: 'network', decision: 'allow', options: {} }, 1)
    expect(service.decisionOf('network')).toBe('allow')
    expect(service.decisionOf('commands')).toBe('ask')
  })

  it('takes the most restrictive decision when policies are composed', () => {
    expect(mergePermissionDecisions('allow', 'ask')).toBe('ask')
    expect(mergePermissionDecisions('ask', 'deny')).toBe('deny')
    expect(mergePermissionDecisions('deny', 'allow')).toBe('deny')
  })
})
