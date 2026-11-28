/**
 * profile 标识由实际运行时推导：Node 主版本决定类型剥离行为，Electron 内嵌 Node 与系统 Node
 * 的加载路径不同，必须在标识里区分，否则审计记录会声称一个并未使用的运行时。
 */
export function deriveSandboxProfileVersion(input: { electronAsNode: boolean; nodeVersion: string }): string {
  const major = input.nodeVersion.split('.')[0] ?? input.nodeVersion
  const prefix = input.electronAsNode ? 'electron-node' : 'node'
  return `${prefix}${major}-typescript/1`
}

function assertSafePath(path: string): string {
  for (const char of path) {
    const code = char.charCodeAt(0)
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f)
    if (char === '"' || char === '\\' || isControl) {
      throw new Error('sandbox path contains unsafe characters')
    }
  }
  return path
}

export function buildSandboxProfile(input: {
  runRoot: string
  nodePath: string
  extraReadPaths: string[]
}): string {
  const root = assertSafePath(input.runRoot)
  const node = assertSafePath(input.nodePath)
  const extras = input.extraReadPaths.map((path) => `  (subpath "${assertSafePath(path)}")`).join('\n')
  // dyld 需要读取根目录本身来解析绝对路径；`literal "/"` 只覆盖该目录项、不递归，
  // 无法用 subpath 语义表达，因此不能来自 extraReadPaths。
  // runner 在脚本退出后还要读取 output 复算 hash 并写入 evidence，两个目录同时需要可读。
  return `(version 1)
(deny default)
(allow process-exec (literal "${node}"))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read*
  (subpath "${root}/input")
  (subpath "${root}/script")
  (subpath "${root}/runtime")
  (subpath "${root}/output")
  (subpath "${root}/evidence")
  (literal "${root}/profile.sbpl")
  (literal "/dev/null")
  (literal "/dev/urandom")
  (literal "/dev/random")
  (literal "/")
  (subpath "/usr/lib")
  (subpath "/System/Library/Frameworks")
  (subpath "/System/Library/PrivateFrameworks")
  (subpath "/System/Library/OpenSSL")${extras ? `\n${extras}` : ''}
)
(allow file-write*
  (subpath "${root}/output")
  (subpath "${root}/evidence")
  (literal "/dev/null")
)
`
}

export function buildNodeArgs(input: {
  runRoot: string
  maxOldSpaceMb: number
  extraReadPaths?: string[]
}): string[] {
  const root = input.runRoot
  // Node 的 permission 模型按参数逐个累加；Electron 需要额外的框架根才能加载 dyld 依赖。
  const extraReads = (input.extraReadPaths ?? []).map((path) => `--allow-fs-read=${path}`)
  return [
    '--permission',
    `--allow-fs-read=${root}`,
    ...extraReads,
    `--allow-fs-write=${root}/output`,
    `--allow-fs-write=${root}/evidence`,
    `--max-old-space-size=${input.maxOldSpaceMb}`,
    '--experimental-strip-types'
  ]
}
