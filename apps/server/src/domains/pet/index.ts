/** Pet 生命周期与独立模型导入的持久化入口。 */
export { PetModelImportService } from './model-import'
export type { PetModelImportResponse, PetModelImportServiceDeps } from './model-import'

/** Pet HTTP 路由注册。 */
export { registerPetModelImportRoutes } from './routes/model-imports'
export type { PetModelImportRouteDeps } from './routes/model-imports'
