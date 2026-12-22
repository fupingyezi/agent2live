import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { toolSpecOfHandle } from '@agent2live/agent-runtime'
import { FileGrantService } from '../../../platform/services/file-grants'
import { createFileTools, listFiles, readLines, searchFiles } from '../files'

const ctx = {
  runId: 'run',
  sessionId: 'session',
  definitionId: 'agent.debug.chat',
  scope: { kind: 'debug', id: 'one' }
}

let dir: string

let root: string

let grants: FileGrantService

let rootId: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'file-grant-'))
  root = join(dir, '设定集')
  await mkdir(join(root, '人物'), { recursive: true })
  await writeFile(join(root, '人物', '角色.txt'), '角色\r\n发饰：彩带.*\n发饰：发簪')
  grants = new FileGrantService()
  rootId = (await grants.grant(ctx, root)).rootId
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('文件工具', () => {
  it('仅通过授权 ID 和相对路径定位文本，检索结果保留原始行号、片段和出处', async () => {
    expect(await listFiles(grants, ctx, {})).toEqual({ roots: [{ rootId, name: '设定集' }] })
    const result = await searchFiles(grants, ctx, { rootId, query: '发饰' })
    expect(result.items).toEqual([
      { path: '人物/角色.txt', line: 2, text: '发饰：彩带.*' },
      { path: '人物/角色.txt', line: 3, text: '发饰：发簪' }
    ])
    expect(grants.sources('run')[0]).toEqual({ rootId, name: '设定集', path: '人物/角色.txt', line: 2 })
    expect((await searchFiles(grants, ctx, { rootId, query: '.*' })).items).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain(dir)
    expect(createFileTools(grants).map((handle) => toolSpecOfHandle(handle)?.capabilities)).toEqual([
      ['files'],
      ['files'],
      ['files']
    ])
  })

  it('未选择、跨会话、跨助手、跨项目、撤销后继续对话均不可读', async () => {
    for (const other of [
      {},
      { ...ctx, sessionId: 'other' },
      { ...ctx, definitionId: 'pet.direct_chat' },
      { ...ctx, scope: { ...ctx.scope, id: 'other' } }
    ]) {
      expect(grants.list(other)).toEqual([])
      await expect(grants.readText(other, rootId, '人物/角色.txt')).rejects.toThrow()
    }
    const pending = grants.readText(ctx, rootId, '人物/角色.txt')
    grants.revoke(rootId)
    await expect(pending).rejects.toThrow()
    await expect(grants.readText(ctx, rootId, '人物/角色.txt')).rejects.toThrow()
    expect(await listFiles(grants, ctx, {})).toEqual({ roots: [] })
  })
})

describe('文件访问边界', () => {
  it('拒绝越界、链接、隐藏项、凭据、依赖目录和二进制文件', async () => {
    await writeFile(join(dir, 'outside'), '发饰')
    await symlink(join(dir, 'outside'), join(root, 'alias'))
    await symlink(dir, join(root, 'linked'), 'dir')
    await link(join(dir, 'outside'), join(root, 'hardlink'))
    await mkdir(join(root, 'node_modules'))
    for (const name of ['.env', 'credentials.json', 'node_modules/secret.txt', 'key.pem', 'id_rsa']) {
      await writeFile(join(root, name), '发饰')
    }
    await writeFile(join(root, 'binary'), '发饰\0')
    for (const name of [
      '../outside',
      join(dir, 'outside'),
      'C:\\outside',
      'alias',
      'linked/outside',
      'hardlink',
      '.env',
      'credentials.json',
      'node_modules/secret.txt',
      'key.pem',
      'id_rsa',
      'binary'
    ]) {
      await expect(grants.readText(ctx, rootId, name)).rejects.toThrow()
    }
    expect((await searchFiles(grants, ctx, { rootId, query: '发饰' })).items).toHaveLength(2)
  })

  it('所选目录被替换后仍然拒绝读取', async () => {
    await rename(root, join(dir, 'old'))
    await mkdir(root)
    await writeFile(join(root, 'other'), '发饰')
    await expect(grants.readText(ctx, rootId, 'other')).rejects.toThrow()
    await expect(listFiles(grants, ctx, { rootId })).rejects.toThrow()
  })

  it('按行数、字节和页限制截断，游标可继续检索', async () => {
    await writeFile(join(root, 'text'), '彩带\n'.repeat(210))
    await writeFile(join(root, 'long'), '文'.repeat(40000))
    const first = await searchFiles(grants, ctx, { rootId, query: '彩带' })
    expect(first.items).toHaveLength(50)
    expect(first.truncated).toBe(true)
    const next = await searchFiles(grants, ctx, { rootId, query: '彩带', cursor: first.cursor! })
    expect(next.items[0]).toMatchObject({ path: 'text', line: 51 })
    const lines = await readLines(grants, ctx, { rootId, path: 'text' })
    expect(lines.lines).toHaveLength(200)
    expect(lines.truncated).toBe(true)
    const long = await readLines(grants, ctx, { rootId, path: 'long' })
    expect(Buffer.byteLength(long.lines[0]!.text)).toBeLessThanOrEqual(32768)
    expect(long.truncated).toBe(true)
  })
})
