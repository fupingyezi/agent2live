import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrate } from '../src/platform/db/migrate'

const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url))

/** 转换预检查询的列由最新迁移补上；打开副本库时先应用迁移，未迁移的副本也能执行预检。 */
export function openMigratedDatabase(file: string): Database.Database {
  const db = new Database(file)
  migrate(db, migrationsDir)
  return db
}
