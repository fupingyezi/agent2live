import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../../../../tests/helpers/app'
import { JobEngine } from '../../../platform/jobs/engine'
import { IdempotencyService } from '../../../platform/services/idempotency'
import { UserTaskService, USER_TASK_JOB_TYPE } from '../user-tasks'
import { taskScope } from '../user-task-tools'

const pet = { kind: 'pet', id: 'pet1' } as const

const create = { title: '拆图', steps: ['头发', '眼睛', '嘴巴'] }

const daily = { localTime: '2027-03-13T08:00', timezone: 'America/New_York', repeat: 'daily' } as const

let fixture: TestDatabase

function boot() {
  const { db, clock, eventStore } = fixture
  const tasks = new UserTaskService({ db, clock, idempotency: new IdempotencyService(db, clock) })
  const jobs = new JobEngine({
    db,
    clock,
    events: eventStore,
    workerId: 'test',
    handlers: new Map([[USER_TASK_JOB_TYPE, tasks.job()]])
  })
  return { tasks, jobs, clock }
}

beforeEach(() => {
  fixture = createTestDatabase()
  fixture.clock.set(Date.parse('2027-03-13T12:00Z'))
  fixture.db.exec(`
 insert into characters(id,title,created_at,updated_at) values ('c','角色',0,0);
 insert into pets(id,name,character_id,window_config_json,created_at,updated_at)
 values ('pet1','角色甲','c','{}',0,0),('pet2','角色乙','c','{}',0,0);
 insert into art_projects(id,character_id,title,stage,created_at,updated_at) values ('project1','c','立绘','idea_draft',0,0);
 `)
})

afterEach(() => fixture.db.close())

describe('user tasks', () => {
  it('deduplicates create, reports progress and rejects stale writes and cross-scope ids', () => {
    const { tasks } = boot()
    const task = tasks.create(pet, create, 'create-1')
    expect(tasks.create(pet, create, 'create-1')).toEqual(task)
    expect(() => tasks.create(pet, { title: '其他' }, 'create-1')).toThrow('IDEMPOTENCY_KEY_REUSED')
    expect(tasks.list(pet)).toHaveLength(1)
    const change = {
      taskId: task.id,
      version: task.version,
      steps: task.steps.map((step, i) => ({ ...step, done: i < 2 }))
    }
    const updated = tasks.update(pet, change, 'update-1')
    expect(updated.progress).toBe('2/3')
    expect(tasks.update(pet, change, 'update-1')).toEqual(updated)
    expect(() => tasks.update(pet, change, 'update-2')).toThrow('ROW_VERSION_CONFLICT')
    expect(() => tasks.update({ ...pet, id: 'pet2' }, change, 'update-1')).toThrow('RESOURCE_NOT_FOUND')
    expect(tasks.list({ kind: 'project', id: 'project1' })).toEqual([])
    expect(() => tasks.create({ ...pet, id: 'missing' }, create, 'create-1')).toThrow('RESOURCE_NOT_FOUND')
  })
  it('only binds a direct chat to its pet and isolates unbound debug sessions', () => {
    expect(taskScope({ definitionId: 'pet.direct_chat', scope: pet })).toEqual(pet)
    expect(() => taskScope({ definitionId: 'pet.memory_extract', scope: pet })).toThrow()
    expect(taskScope({ definitionId: 'agent.debug.chat', sessionId: 'abc', scope: pet })).toEqual({
      kind: 'debug',
      id: 'abc'
    })
    const project = { kind: 'project', id: 'project1' }
    expect(taskScope({ definitionId: 'agent.debug.chat', scope: project })).toEqual(project)
  })
})

describe('user task reminders', () => {
  it('coalesces days missed across a restart, keeps local wall time through DST and consumes only once', async () => {
    const { tasks, clock } = boot()
    const task = tasks.create(pet, create, 'create-1')
    const scheduled = tasks.schedule(pet, { taskId: task.id, version: 1, ...daily }, 'schedule-1')
    expect(scheduled.reminder?.nextAt).toBe(Date.parse('2027-03-13T13:00Z'))
    clock.set(Date.parse('2027-03-17T19:00Z'))
    const restart = boot()
    restart.tasks.scan(restart.jobs)
    restart.tasks.scan(restart.jobs)
    await restart.jobs.tick()
    expect(fixture.db.prepare('select count(*) as n from jobs').get()).toEqual({ n: 1 })
    expect(restart.tasks.list(pet)[0]?.reminder?.nextAt).toBe(Date.parse('2027-03-18T12:00Z'))
    expect(restart.tasks.claim('pet2')).toEqual([])
    expect(restart.tasks.claim()).toEqual([])
    expect(boot().tasks.claim('pet1')).toMatchObject([{ title: '拆图' }])
    expect(boot().tasks.claim('pet1')).toEqual([])
  })
  it.each(['queued', 'pending'])('suppresses a cancelled reminder when %s', async (stage) => {
    const { tasks, clock, jobs } = boot()
    const task = tasks.create(pet, create, 'create-1')
    tasks.schedule(pet, { taskId: task.id, version: 1, ...daily }, 'schedule-1')
    clock.set(Date.parse('2027-03-13T13:00Z'))
    tasks.scan(jobs)
    if (stage === 'pending') await jobs.tick()
    const current = tasks.list(pet)[0]!
    tasks.cancel(pet, { taskId: task.id, version: current.version, target: 'reminder' }, 'cancel-1')
    await jobs.tick()
    expect(tasks.claim('pet1')).toEqual([])
    expect(tasks.list(pet)[0]?.reminder).toBeNull()
  })
  it('rejects invalid, missing and ambiguous wall times, then handles weekly and one-time rescheduling', async () => {
    const { tasks, clock, jobs } = boot()
    const task = tasks.create(pet, create, 'create-1')
    const input = { ...daily, taskId: task.id, version: 1 }
    for (const localTime of [
      '2027-03-14T02:30',
      '2027-11-07T01:30',
      '2027-04-31T10:30',
      '2027-03-13T06:00'
    ]) {
      expect(() => tasks.schedule(pet, { ...input, localTime }, 'schedule-1')).toThrow('REQUEST_INVALID')
    }
    tasks.schedule(pet, { ...input, repeat: 'weekly' }, 'schedule-1')
    clock.set(Date.parse('2027-03-13T13:00Z'))
    tasks.scan(jobs)
    await jobs.tick()
    const next = tasks.list(pet)[0]!
    expect(next.reminder?.nextAt).toBe(Date.parse('2027-03-20T12:00Z'))
    tasks.schedule(
      pet,
      { ...input, version: next.version, repeat: 'once', localTime: '2027-03-15T10:00' },
      'schedule-2'
    )
    expect(tasks.claim('pet1')).toEqual([])
    clock.set(Date.parse('2027-03-15T14:00Z'))
    tasks.scan(jobs)
    await jobs.tick()
    expect(tasks.claim('pet1')).toHaveLength(1)
    expect(tasks.list(pet)[0]?.reminder).toBeNull()
  })
})

describe('resume racing the renderer', () => {
  it('waits for the overdue scan before claiming a prior pending notice', async () => {
    const { tasks, clock, jobs } = boot()
    const task = tasks.create(pet, create, 'create-1')
    tasks.schedule(pet, { taskId: task.id, version: 1, ...daily }, 'schedule-1')
    clock.set(Date.parse('2027-03-13T13:00Z'))
    tasks.scan(jobs)
    await jobs.tick()
    clock.set(Date.parse('2027-03-18T13:00Z'))
    expect(tasks.claim('pet1')).toEqual([])
    tasks.scan(jobs)
    await jobs.tick()
    expect(tasks.claim('pet1')).toHaveLength(1)
    expect(tasks.claim('pet1')).toEqual([])
  })
  it('deduplicates creation after reopening a session more than a day later', () => {
    const { tasks, clock } = boot()
    const task = tasks.create(pet, create, 'create-1')
    clock.advance(2 * 86_400_000)
    expect(boot().tasks.create(pet, create, 'create-1')).toEqual(task)
  })
})
