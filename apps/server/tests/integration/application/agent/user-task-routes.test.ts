import { it, expect } from 'vitest'
import type { UserTaskDto } from '@agent2live/contracts'
import { createTestApp } from '../../../helpers/app'
import { seedProject } from '../../../helpers/seed-prompt'

it('keeps reminder delivery and project edits behind scope, idempotency and version checks', async () => {
  const ctx = await createTestApp({ now: Date.parse('2027-03-13T12:00Z') })
  try {
    const { project } = await seedProject(ctx)
    const url = '/api/v1/user-tasks/project/' + project.id
    const headers = { ...ctx.auth, 'idempotency-key': 'create-task-1' }
    const create = () => ctx.app.inject({ method: 'POST', url, headers, payload: { title: '检查图层' } })
    const task = (await create()).json<UserTaskDto>()
    expect(task.scope).toEqual({ kind: 'project', id: project.id })
    expect((await create()).json()).toEqual(task)
    const item = url + '/' + task.id
    const schedule = await ctx.app.inject({
      method: 'PUT',
      url: item + '/reminder',
      headers: { ...headers, 'idempotency-key': 'schedule-1', 'if-match': '"1"' },
      payload: { localTime: '2027-03-13T12:01', timezone: 'UTC', repeat: 'once' }
    })
    expect(schedule.statusCode).toBe(200)
    const stale = await ctx.app.inject({
      method: 'DELETE',
      url: item,
      headers: { ...headers, 'idempotency-key': 'cancel-task-1', 'if-match': '"1"' }
    })
    expect(stale.statusCode).toBe(409)
    ctx.clock.advance(60000)
    ctx.services.userTasks.scan(ctx.services.jobs)
    await ctx.services.jobs.tick()
    const claim = async () =>
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/user-reminders/claim',
          headers: ctx.auth,
          payload: {}
        })
      ).json()
    expect(await claim()).toMatchObject({ items: [{ title: '检查图层' }] })
    expect(await claim()).toEqual({ items: [] })
    const latest = ctx.services.userTasks.list(task.scope)[0]!
    const cancelled = await ctx.app.inject({
      method: 'DELETE',
      url: item,
      headers: { ...headers, 'idempotency-key': 'cancel-task-2', 'if-match': String(latest.version) }
    })
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' })
    expect((await ctx.app.inject({ url, headers: ctx.auth })).json()).toEqual({ items: [] })
  } finally {
    await ctx.close()
  }
})
