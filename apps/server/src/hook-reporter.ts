import { randomUUID } from 'node:crypto'
import { readHookFields } from './hooks/fields'
import { loadReporterRuntime, parseReporterArgs } from './hooks/runtime'
import { buildHookSignal } from './hooks/signal'

const TOTAL_BUDGET_MS = 1000
const HTTP_BUDGET_MS = 500

async function report(): Promise<void> {
  const observedAt = Date.now()
  const args = parseReporterArgs(process.argv.slice(2))
  if (args === null) return
  const runtime = loadReporterRuntime(args)
  if (runtime === null) return
  const fields = await readHookFields(process.stdin)
  if (fields === null) return
  const deliveryId = randomUUID()
  const signal = buildHookSignal({
    source: args.source,
    installationId: args.installationId,
    deliveryId,
    observedAt,
    fields
  })
  if (signal === null) return
  const remaining = TOTAL_BUDGET_MS - (Date.now() - observedAt)
  if (remaining <= 0) return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.min(HTTP_BUDGET_MS, remaining))
  try {
    const response = await fetch(`${runtime.baseUrl}/api/v1/external-task-events`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.credential}`,
        'content-type': 'application/json',
        'idempotency-key': deliveryId
      },
      body: JSON.stringify(signal),
      redirect: 'error',
      signal: controller.signal
    })
    await response.arrayBuffer()
  } catch {
    // reporter 的所有失败都安全退出，不写 stdout，也不阻塞 CLI。
  } finally {
    clearTimeout(timer)
  }
}

void report()
  .catch(() => undefined)
  .finally(() => process.exit(0))
