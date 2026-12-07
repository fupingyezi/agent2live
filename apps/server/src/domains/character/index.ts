/** 角色与角色设定版本的持久化入口。 */
export { CharacterBriefService } from './services/character-briefs'
export { CharacterService } from './services/characters'

/** 艺术项目及其分支树的持久化入口。 */
export { ProjectService, type ArtProjectDto } from './services/projects'
export { ProjectTreeService } from './services/project-tree'

/** 项目分支链接的行查询、DTO 转换与分支切片。 */
export { artProjectForkSlice, loadForkLinkRow, toForkLinkDto, type ForkLinkRow } from './services/fork-query'

/** 角色备份的生成、校验与下载。 */
export { assertBackupSize, BackupService } from './services/backups'

/** 角色备份任务的队列定义。 */
export { BACKUP_JOB_TYPE, createCharacterBackupJob } from './jobs/character-backup'

/** 角色、项目与备份的 HTTP 路由注册。 */
export { registerBackupRoutes } from './routes/backups'
export { registerCharacterRoutes } from './routes/characters'
export { registerProjectRoutes } from './routes/projects'
