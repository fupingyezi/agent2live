import { chmod, lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 脚本可以把目录 chmod 成 000；清理前先递归恢复宿主所需的访问位，再删除。
 * 任何清理错误都由调用方吞掉，运行结论不能被清理失败改写。
 */
async function makeRemovable(path: string): Promise<void> {
  let info
  try {
    info = await lstat(path)
  } catch {
    return
  }
  // chmod 会跟随符号链接；脚本放的链接只删除链接本身，绝不改动宿主外的目标。
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    try {
      await chmod(path, 0o700)
    } catch {
      // 目录可能已被并发删除；继续尝试其子项。
    }
    let names: string[] = []
    try {
      names = await readdir(path)
    } catch {
      return
    }
    for (const name of names) await makeRemovable(join(path, name))
    return
  }
  try {
    await chmod(path, 0o600)
  } catch {
    // 文件可能已被并发删除。
  }
}

export async function removeTree(path: string): Promise<void> {
  await makeRemovable(path)
  await rm(path, { recursive: true, force: true, maxRetries: 3 })
}
