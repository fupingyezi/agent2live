export const PROFILE_VERSION = 'node22-typescript/1'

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

export function buildNodeArgs(input: { runRoot: string; maxOldSpaceMb: number }): string[] {
  const root = input.runRoot
  return [
    '--permission',
    `--allow-fs-read=${root}`,
    `--allow-fs-write=${root}/output`,
    `--allow-fs-write=${root}/evidence`,
    `--max-old-space-size=${input.maxOldSpaceMb}`,
    '--experimental-strip-types'
  ]
}
