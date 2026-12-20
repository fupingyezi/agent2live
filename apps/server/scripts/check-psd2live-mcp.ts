import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Psd2LiveWorkerManager } from '../src/domains/live2d/rig/worker-manager'
import { connectPsd2Live } from '../src/domains/live2d/rig/psd2live-client'

const directory = process.argv[2]
if (!directory) throw new Error('PSD2LIVE_BUNDLE_MISSING')
const workDir = await mkdtemp(join(tmpdir(), 'packaged-mcp-'))
const workers = new Psd2LiveWorkerManager({
  env: { ...process.env, AGENT2LIVE_PACKAGED: '1', PSD2LIVE_DIR: directory }
})
try {
  const lease = await workers.ensure({ workDir, isolated: true })
  try {
    const client = await connectPsd2Live({ url: lease.url, token: lease.token })
    try {
      await client.inspectWorkspace({ signal: AbortSignal.timeout(15000) })
      if (!client.hasTool('author_axis') || !client.hasTool('workspace_apply_edits'))
        throw new Error('PSD2LIVE_MCP_EDITING_MISSING')
      if (!client.invokeDiscovered || !client.listTools) throw new Error('PSD2LIVE_MCP_DISCOVERY_MISSING')
      const operations = new Set<string>()
      let offset = 0
      for (;;) {
        const page = await client.invokeDiscovered(
          'workspace_list_operations',
          { request: { limit: 64, offset } },
          { signal: AbortSignal.timeout(15000) }
        )
        const data = (page.content as { data?: { items: { id: string }[]; total: number; next?: number } })
          .data
        if (page.isError || !data?.items.length) throw new Error('PSD2LIVE_MCP_CATALOG_MISSING')
        for (const item of data.items) operations.add(item.id)
        if (operations.size === data.total) break
        if (!data.next || data.next <= offset) throw new Error('PSD2LIVE_MCP_CATALOG_INCOMPLETE')
        offset = data.next
      }
      console.log('Packaged MCP ready', client.serverInfo(), {
        tools: client.listTools().length,
        operations: operations.size
      })
    } finally {
      await client.close()
    }
  } finally {
    await lease.release()
  }
} finally {
  await workers.close()
  await rm(workDir, { recursive: true, force: true })
}
