import type { Readable, Writable } from 'node:stream'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { AppError } from '../../../platform/errors'
import { resolvePsd2LiveCliRuntime, type Psd2LiveCliRuntime } from './psd2live-cli'
import type { BinderWorkerLease } from './worker-manager'

function unavailable(reason: string) {
  return new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason })
}

function entry(runtime: Psd2LiveCliRuntime, packaged: boolean): string[] {
  const bridge = join(runtime.directory, 'bridge')
  if (existsSync(join(bridge, 'Agent2LiveMcp.class'))) {
    return ['-cp', [bridge, ...runtime.classpath].join(delimiter), 'Agent2LiveMcp']
  }
  if (!packaged) {
    for (const start of [process.cwd(), typeof __dirname === 'string' ? __dirname : process.cwd()]) {
      let dir = resolve(start)
      while (dir !== dirname(dir)) {
        const source = join(dir, 'scripts', 'Agent2LiveMcp.java')
        if (existsSync(source)) return ['-cp', runtime.classpath.join(delimiter), source]
        dir = dirname(dir)
      }
    }
  }
  throw unavailable('mcp_bridge_missing')
}

// The JVM chooses its own loopback port. Never send a token to a guessed port.
export async function startPrivateWorker(input: {
  env: NodeJS.ProcessEnv
  runDir: string
  token: string
  timeoutMs: number
  controller: AbortController
  signal: AbortSignal
}): Promise<BinderWorkerLease> {
  const { env, runDir, token, controller } = input
  const runtime = await resolvePsd2LiveCliRuntime(env)
  if (!runtime) throw unavailable('psd2live_cli_missing')
  const signal = AbortSignal.any([input.signal, controller.signal])
  signal.throwIfAborted()
  const child = spawn(
    runtime.command,
    [
      ...runtime.jvmArgs,
      '-Djava.awt.headless=true',
      '-Duser.home=' + runDir,
      ...entry(runtime, env.AGENT2LIVE_PACKAGED === '1')
    ],
    {
      cwd: runDir,
      env: {
        PATH: env.PATH,
        SystemRoot: env.SystemRoot,
        HOME: runDir,
        LOCALAPPDATA: runDir,
        PSD2LIVE_WORK_DIR: runDir,
        PSD2LIVE_MCP_TOKEN: token
      },
      stdio: ['pipe', 'pipe', 'ignore']
    }
  )
  child.stdin.on('error', () => undefined)
  let exited = false
  const closed = new Promise<void>((done) =>
    child.once('close', () => {
      exited = true
      done()
    })
  )
  const stop = () => {
    if (exited) return
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
    kill.unref()
    void closed.then(() => clearTimeout(kill))
  }
  signal.addEventListener('abort', stop, { once: true })
  const port = await waitForPort(child, closed, input.timeoutMs).catch(async (error) => {
    stop()
    await closed
    throw error
  })
  return {
    url: 'http://127.0.0.1:' + port + '/mcp',
    token,
    runDir,
    exited: () => exited,
    async release() {
      controller.abort()
      await closed
    }
  }
}

function waitForPort(
  child: ChildProcessByStdio<Writable, Readable, null>,
  closed: Promise<void>,
  timeoutMs: number
) {
  return new Promise<number>((accept, reject) => {
    const timer = setTimeout(() => reject(unavailable('startup_timeout')), timeoutMs)
    let output = ''
    child.once('error', () => reject(unavailable('spawn_failed')))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output = (output + chunk).slice(-2048)
      const match = /AGENT2LIVE_MCP_PORT=(\d+)\r?\n/.exec(output)
      if (match) {
        clearTimeout(timer)
        accept(Number(match[1]))
      }
    })
    void closed.then(() => {
      clearTimeout(timer)
      reject(unavailable('process_exit'))
    })
  })
}
