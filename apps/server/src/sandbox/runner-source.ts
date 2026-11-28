export const RUNNER_VERSION = 'runner/1'

/**
 * runner 在沙箱内运行：加载脚本入口，以固定 ctx 调用 main，把返回值写成 evidence/result.json，
 * 由宿主复算输出 hash。脚本无法自报 hash，因为 manifest 由 runner 生成。
 */
export const RUNNER_SOURCE = String.raw`import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const runRoot = process.env.A2L_RUN_ROOT
if (!runRoot) {
  console.error('A2L_RUN_ROOT missing')
  process.exit(2)
}

const outputDir = join(runRoot, 'output')
const inputDir = join(runRoot, 'input')
const entry = process.env.A2L_ENTRY ?? join(runRoot, 'script', 'main.mjs')

function listInputs() {
  const names = readdirSync(inputDir).sort()
  return names.map((name) => ({ name, path: join(inputDir, name), bytes: statSync(join(inputDir, name)).size }))
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

async function main() {
  const mod = await import(pathToFileURL(entry).href)
  if (typeof mod.main !== 'function') {
    console.error('script must export async function main(ctx)')
    process.exit(3)
  }
  const ctx = {
    inputs: listInputs(),
    output(name) {
      return join(outputDir, name)
    },
    log(message) {
      console.log(String(message))
    }
  }
  const returned = await mod.main(ctx)
  const claimed = returned && Array.isArray(returned.outputs) ? returned.outputs : []
  const outputs = claimed.map((output) => {
    const path = join(outputDir, output.name)
    return {
      name: output.name,
      mediaType: output.mediaType,
      sha256: sha256File(path),
      bytes: statSync(path).size
    }
  })
  const notes = returned && Array.isArray(returned.notes) ? returned.notes.map(String) : []
  writeFileSync(
    join(runRoot, 'evidence', 'result.json'),
    JSON.stringify({ outputs, notes, metrics: { heapUsedBytes: process.memoryUsage().heapUsed } }, null, 2)
  )
  // 脚本可能遗留 timer 或打开的 handle；成功后立即退出，避免进程拖到超时或稍后覆盖证据。
  process.exit(0)
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error))
  process.exit(1)
})
`
