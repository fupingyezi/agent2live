import { existsSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  applyLive2DDocumentConversion,
  preflightLive2DDocumentConversion
} from '../src/domains/live2d/document-conversion'
import { EventStore } from '../src/platform/events/store'
import { AssetService } from '../src/platform/services/assets'
import { AuditService } from '../src/platform/services/audit'
import { BlobStore } from '../src/platform/services/blobs'
import { systemClock } from '../src/platform/services/clock'

const args = process.argv.slice(2)

const apply = args.includes('--apply')

const dataDir = args.find((arg) => !arg.startsWith('--')) ?? process.env.AGENT2LIVE_DATA_DIR ?? ''

if (dataDir.length === 0) {
  console.error('usage: tsx scripts/live2d-document-conversion.ts <dataDir> [--apply]')
  process.exit(1)
}

const file = join(dataDir, 'app.sqlite')

if (!existsSync(file)) {
  console.error(`app.sqlite not found under ${dataDir}`)
  process.exit(1)
}

const db = new Database(file, { readonly: !apply })

try {
  if (apply) {
    const blobs = new BlobStore(dataDir)
    const events = new EventStore(db)
    const audit = new AuditService(db, systemClock)
    const assets = new AssetService({ db, blobs, events, audit, clock: systemClock })
    console.log(JSON.stringify(applyLive2DDocumentConversion(db, { dataDir, assets }), null, 2))
  } else {
    console.log(JSON.stringify(preflightLive2DDocumentConversion(db, { dataDir }), null, 2))
  }
} finally {
  db.close()
}
