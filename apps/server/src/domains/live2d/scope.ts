/**
 * Live2D 文档域唯一的 run scope 种类。准备、图层、绑定三份文档共用它，
 * 具体是哪一种文档由 scope id 指向的文档决定，工具在绑定解析时自行校验。
 * 单独成文件是为了让工具不必反向依赖域注册（域注册本身就引用定义与工具）。
 */
export const LIVE2D_DOCUMENT_AGENT_SCOPE = 'live2dDocument'
