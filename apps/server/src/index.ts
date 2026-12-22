import { join } from 'node:path'
import { buildApp } from './app/app'
import { loadConfig } from './app/config'
import { openDatabase } from './platform/db/client'
import { migrate } from './platform/db/migrate'
import { removeEndpointFile, writeEndpointFile } from './app/endpoint'
import { EventStore } from './platform/events/store'
import { BrokerSecretResolver, type BrokerPort } from './platform/services/broker-resolver'
import { systemClock } from './platform/services/clock'
import { createServices } from './app/container'
import { StaticSecretResolver, type SecretResolver } from './platform/services/secret-resolver'
import { installBundledSkills } from './application/skills/bundled'
import { receiveFileGrant } from './application/tools/file-grant-routes'

interface ParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort
const secrets: SecretResolver = parentPort
  ? new BrokerSecretResolver({
      postMessage: (message) => parentPort.postMessage(message),
      onMessage: (listener) => parentPort.on('message', (event) => listener(event.data))
    } satisfies BrokerPort)
  : new StaticSecretResolver(new Map())

function listenForFileGrants(
  db: ReturnType<typeof openDatabase>,
  fileGrants: ReturnType<typeof createServices>['fileGrants']
): void {
  parentPort?.on('message', ({ data }) => {
    void receiveFileGrant(db, fileGrants, data).then((response) => {
      if (response) parentPort.postMessage(response)
    })
  })
}

async function main(): Promise<void> {
  const config = loadConfig()
  // 随包 Skill 在构造磁盘来源和运行时定义前落盘；安装失败按 SKILL_INVALID 终止启动。
  if (config.bundledSkillsDir !== null) {
    await installBundledSkills({ sourceDir: config.bundledSkillsDir, dataDir: config.dataDir })
  }
  const db = openDatabase(join(config.dataDir, 'app.sqlite'))
  let services: ReturnType<typeof createServices> | null = null
  try {
    migrate(db, config.migrationsDir)
    const eventStore = new EventStore(db)
    services = createServices({
      db,
      dataDir: config.dataDir,
      events: eventStore,
      clock: systemClock,
      secrets,
      workerId: 'sidecar'
    })
    listenForFileGrants(db, services.fileGrants)
    // 监听前完成中断扫描：不可安全恢复的运行必须在服务接受请求前收敛，扫描失败直接终止启动。
    await services.agent.sweep()
    // 崩溃后租约可能仍显示存活：首次扫描跳过它们，由 TTL 周期的补扫在过期后收敛。
    const stopLeaseSweep = services.agent.startLeaseSweep()
    const app = buildApp({
      token: config.token,
      dataDir: config.dataDir,
      db,
      eventStore,
      services,
      exposeDefinitionDebug: process.env.AGENT_DEBUG_CONSOLE === '1'
    })
    const endpointFile = join(config.dataDir, 'runtime', 'endpoint.json')
    const address = await app.listen({ host: '127.0.0.1', port: config.port })
    const port = new URL(address).port
    const baseUrl = `http://127.0.0.1:${port}`
    writeEndpointFile(endpointFile, {
      baseUrl,
      token: config.token,
      pid: process.pid,
      startedAt: config.startedAt
    })

    // Publish the endpoint before consuming the persistent queue so the renderer can connect first.
    services.jobs.start()
    services.userTasks.start(services.jobs)
    // 外部工具来源连接可能较慢：就绪后再后台同步，注册完成前创建的运行只看到宿主工具。
    services.agent.startToolSourceSync()

    const running = services
    let closing = false
    const shutdown = async (): Promise<void> => {
      if (closing) return
      closing = true
      removeEndpointFile(endpointFile)
      stopLeaseSweep()
      try {
        running.userTasks.stop()
        await running.jobs.stop()
        // Agent 循环持有存储写入：先中止并等它们退出，再关闭外部工具子进程、HTTP 与 SQLite。
        await running.agent.harness.close()
        // 后台来源同步同样写库：限时等待其结束，避免 SQLite 在写入过程中被关闭。
        await running.agent.waitForToolSourceSync(1_000)
        await running.agent.toolSource?.close()
        // 绑定与预览 worker 是脱离 Node 事件循环的子进程，必须显式终止。
        await running.live2dWorkers.close().catch(() => undefined)
        await app.close()
      } finally {
        db.close()
        process.exit(0)
      }
    }
    process.on('SIGTERM', () => void shutdown())
    process.on('SIGINT', () => void shutdown())
  } catch (error) {
    await services?.live2dWorkers.close().catch(() => undefined)
    db.close()
    throw error
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
