import { existsSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  applyProviderConnectionConversion,
  preflightProviderConnectionConversion
} from '../src/domains/provider'

const args = process.argv.slice(2)

const apply = args.includes('--apply')

const dataDir = args.find((arg) => !arg.startsWith('--')) ?? process.env.AGENT2LIVE_DATA_DIR ?? ''

if (dataDir.length === 0) {
  console.error('usage: tsx scripts/provider-connection-conversion.ts <dataDir> [--apply]')
  process.exit(1)
}

const file = join(dataDir, 'app.sqlite')

if (!existsSync(file)) {
  console.error(`app.sqlite not found under ${dataDir}`)
  process.exit(1)
}

const db = new Database(file, { readonly: !apply })

try {
  const report = apply ? applyProviderConnectionConversion(db) : preflightProviderConnectionConversion(db)
  console.log(JSON.stringify(report, null, 2))
} finally {
  db.close()
}
