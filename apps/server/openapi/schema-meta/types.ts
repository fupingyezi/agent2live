/** 数据模型的中文名、整体说明与完整样例。 */
export interface SchemaMeta {
  /** Apifox 数据模型中文名。 */
  title: string
  /** 模型整体说明，注入为 schema description。 */
  description: string
  /** 完整样例值，时间戳使用 wire 格式的 ISO 字符串。 */
  example?: unknown
  /** 字段说明；键为相对模型的属性路径，数组元素以 items 连接。 */
  properties?: Record<string, string>
}
