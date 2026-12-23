import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { applyGenerationConversion, preflightGenerationConversion } from '../src/domains/artwork'
import { openMigratedDatabase } from './conversion-database'

const args = process.argv.slice(2)

const apply = args.includes('--apply')

const dataDir = args.find((arg) => !arg.startsWith('--')) ?? process.env.AGENT2LIVE_DATA_DIR ?? ''

if (dataDir.length === 0) {
  console.error('usage: tsx scripts/generation-conversion.ts <dataDir> [--apply]')
  process.exit(1)
}

const file = join(dataDir, 'app.sqlite')

if (!existsSync(file)) {
  console.error(`app.sqlite not found under ${dataDir}`)
  process.exit(1)
}

const db = openMigratedDatabase(file)

try {
  const report = apply ? applyGenerationConversion(db) : preflightGenerationConversion(db)
  console.log(JSON.stringify(report, null, 2))
} finally {
  db.close()
}
