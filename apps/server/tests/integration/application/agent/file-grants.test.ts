import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { FileGrantCatalog } from '@agent2live/contracts'
import { receiveFileGrant } from '../../../../src/application/tools/file-grant-routes'
import { createTestApp } from '../../../helpers/app'
import { seedProject } from '../../../helpers/seed-prompt'

it('仅宿主可为有效项目选择目录，工作台可查看和撤销授权但拿不到绝对路径', async () => {
  const ctx = await createTestApp()
  try {
    const { project } = await seedProject(ctx)
    const url = '/api/v1/file-grants'
    const catalog = async () => (await ctx.app.inject({ url, headers: ctx.auth })).json<FileGrantCatalog>()
    const choice = (await catalog()).targets.find(({ target }) => target.scope.id === project.id)!
    const directory = join(ctx.dataDir, '设定集')
    await mkdir(directory)
    const payload = {
      type: 'files.grant',
      id: randomUUID(),
      directory,
      target: choice.target,
      deadline: Date.now() + 10000
    }
    const posted = await ctx.app.inject({ method: 'POST', url, headers: ctx.auth, payload })
    expect(posted.statusCode).toBe(404)
    const receive = (message: unknown) => receiveFileGrant(ctx.db, ctx.services.fileGrants, message)
    expect(await receive({ ...payload, deadline: 0 })).toMatchObject({ ok: false })
    expect(
      await receive({ ...payload, target: { ...choice.target, scope: { kind: 'artProject', id: 'bad' } } })
    ).toMatchObject({ ok: false })
    expect((await catalog()).grants).toEqual([])
    expect(await receive(payload)).toMatchObject({ ok: true })
    const visible = await catalog()
    expect(JSON.stringify(visible)).not.toContain(ctx.dataDir)
    const grant = visible.grants[0]!
    expect(grant).toMatchObject({ name: '设定集', target: choice.target })
    const response = await ctx.app.inject({
      method: 'DELETE',
      url: url + '/' + grant.rootId,
      headers: ctx.auth
    })
    expect(response.statusCode).toBe(204)
    expect((await catalog()).grants).toEqual([])
  } finally {
    await ctx.close()
  }
})
