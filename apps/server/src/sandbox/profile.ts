export const PROFILE_VERSION = 'node22-typescript/1'

function assertSafePath(path: string): string {
  if (path.includes('"') || path.includes('\n')) {
    throw new Error('sandbox path contains unsafe characters')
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
  return `(version 1)
(deny default)
(allow process-fork)
(allow process-exec (literal "${node}"))
(allow signal)
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read*
  (subpath "${root}/input")
  (subpath "${root}/script")
  (subpath "${root}/runtime")
  (literal "${root}/profile.sbpl")
  (literal "/dev/null")
  (literal "/dev/urandom")
  (literal "/dev/random")
  (subpath "/usr/lib")
  (subpath "/System/Library/Frameworks")
  (subpath "/System/Library/PrivateFrameworks")${extras ? `\n${extras}` : ''}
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
