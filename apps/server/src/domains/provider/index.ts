/** Provider 连接、模型目录与调用记录的持久化入口。 */
export {
  ProviderConnectionService,
  normalizeProviderBaseUrl,
  type ProviderConnectionRow
} from './services/provider-connections'

/** 目录与默认选择的唯一读取入口。 */
export {
  mergePresetModels,
  parseProviderConfig,
  presetOfRow,
  readConnectionCatalog,
  selectCatalogModel,
  type ConnectionCatalog,
  type ProviderCatalogRow
} from './services/connection-catalog'

/** 旧单模型连接与废弃能力键的一次性转换。 */
export {
  applyProviderConnectionConversion,
  preflightProviderConnectionConversion,
  type ProviderConnectionConversionReport,
  type ProviderConnectionConversionSkip,
  type ProviderConnectionConversionSkipReason
} from './services/connection-conversion'

/** 上游模型目录的发现与刷新。 */
export { ProviderModelsService } from './services/provider-models'

/** Provider 连通性探测；聊天探针免费，图像探针需显式确认。 */
export { ProviderProbeService } from './services/provider-probes'

/** Provider 调用记录。 */
export { ProviderInvocationService } from './services/provider-invocations'

/** 按连接与模型选择构造聊天或图像适配器。 */
export { ProviderRegistry } from './services/provider-registry'

/** 上游失败的脱敏诊断，供 Agent 网关与工具记录结果。 */
export { providerFailureDetail, providerFailureMessage } from './services/provider-diagnostics'

/** Provider 的 HTTP 路由注册。 */
export { registerProviderRoutes } from './routes/providers'
