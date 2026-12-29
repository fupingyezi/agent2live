/**
 * 枚举取值的中文含义，键为枚举值按顺序用 | 连接后的签名。
 * 相同取值集合在不同字段中语义一致，集中维护可保证每个枚举节点都解释全部取值；
 * 注入时遇到未登记的签名直接报错，新增枚举必须同步补充含义。
 */
export const enumValueMeanings: Record<string, Record<string, string>> = {
  review: { review: '详细审批弹窗' },
  'inline|review': { inline: '内联审批', review: '详细审批弹窗' },
  'network|script|command|generic': {
    network: '外部网络请求',
    script: '脚本执行',
    command: '命令执行',
    generic: '通用详细审批'
  },

  'eyes.left|eyes.right|eyes.shared|mouth': {
    'eyes.left': '左眼',
    'eyes.right': '右眼',
    'eyes.shared': '双眼共用',
    mouth: '嘴部'
  },
  'live2d-facial-parts/1': { 'live2d-facial-parts/1': '脸部部件归组结构版本' },
  'facial-expression-plan/1': { 'facial-expression-plan/1': '脸部表情计划结构版本' },
  'none|eyes|eye_left|eye_right|mouth|unspecified': {
    none: '默认基准，无部件改动',
    eyes: '双眼',
    eye_left: '左眼',
    eye_right: '右眼',
    mouth: '嘴部',
    unspecified: '范围未指定'
  },
  'pending|running|present|reused|needs_confirmation|needs_repair|unauthorized|failed|skipped': {
    pending: '待处理',
    running: '处理中',
    present: '底图已具备',
    reused: '已复用合格素材',
    needs_confirmation: '待确认',
    needs_repair: '需修复',
    unauthorized: '未授权生成',
    failed: '失败',
    skipped: '已跳过'
  },
  'planning|material|generation|validation|preview|write|completed': {
    planning: '计划阶段',
    material: '素材准备',
    generation: '生成阶段',
    validation: '校验阶段',
    preview: '预览阶段',
    write: '写入阶段',
    completed: '已完成'
  },
  'none|reference|generated|reused|base': {
    none: '无素材',
    reference: '引用已有资产',
    generated: '本次生成',
    reused: '复用透明部件',
    base: '基础图层'
  },
  'default|target|explicit|base_pose|reference|confirmed_state': {
    default: '默认动作',
    target: '项目目标',
    explicit: '显式要求',
    base_pose: '底图姿态补齐',
    reference: '可用参考',
    confirmed_state: '已有状态核验'
  },
  'auto|user': { auto: '自动识别', user: '用户确认' },
  'EYES_MISSING|MOUTH_MISSING|FACE_BAKED|LAYER_CONFLICT|COVERAGE_HOLE|UNRESOLVED_OVERLAP|SHARED_EYE_LAYER|CONFIRMATION_INVALID':
    {
      EYES_MISSING: '缺少独立眼部图层',
      MOUTH_MISSING: '缺少独立嘴部图层',
      FACE_BAKED: '五官与底图合层',
      LAYER_CONFLICT: '部件与保护层冲突',
      COVERAGE_HOLE: '隐藏后出现透明穿孔',
      UNRESOLVED_OVERLAP: '未归属图层与目标区域重叠',
      SHARED_EYE_LAYER: '左右眼共用图层',
      CONFIRMATION_INVALID: '分组确认无效'
    },
  null: { null: '无' },
  'artwork.prompt.suggestion': { 'artwork.prompt.suggestion': '提示词助手' },
  artProject: { artProject: '立绘项目' },
  'pet.direct_chat|agent.debug.chat': { 'pet.direct_chat': '桌宠', 'agent.debug.chat': '调试对话' },
  'pet.direct_chat|agent.debug.chat|artwork.prompt.suggestion|live2d.layers.optimize': {
    'pet.direct_chat': '桌宠',
    'agent.debug.chat': '调试对话',
    'artwork.prompt.suggestion': '提示词助手',
    'live2d.layers.optimize': '图层优化'
  },
  'files|web|sandbox|task|memory|bash': {
    files: '文件',
    web: '联网',
    sandbox: '沙箱',
    task: '待办',
    memory: '记忆',
    bash: 'Bash 命令沙箱'
  },
  'pet|project|debug': { pet: '桌宠', project: '立绘项目', debug: '调试会话' },
  'open|done|cancelled': { open: '待办', done: '已完成', cancelled: '已取消' },
  'once|daily|weekly': { once: '一次', daily: '每天', weekly: '每周' },
  system: { system: '系统提示词' },
  user: { user: '用户输入' },
  assistant: { assistant: '助手输出' },
  tool: { tool: '工具结果' },
  'system|user|assistant|tool': {
    system: '系统提示词',
    user: '用户输入',
    assistant: '助手输出',
    tool: '工具结果'
  },
  'input|steer|inject|repair': {
    input: '用户直接输入',
    steer: '运行中转向',
    inject: '自动注入上下文',
    repair: '输出修复输入'
  },
  'auto|manual': {
    auto: '自动生成',
    manual: '用户手动设置'
  },
  'queued|leased|running|waiting_user|succeeded|failed|retrying|cancelled|unknown_outcome': {
    queued: '已入队，等待执行',
    leased: '已被工作进程领取',
    running: '执行中',
    waiting_user: '等待用户操作',
    succeeded: '已成功',
    failed: '已失败',
    retrying: '等待重试',
    cancelled: '已取消',
    unknown_outcome: '结果未知，需要人工核对'
  },
  'queued|running|waiting_approval|waiting_user|waiting_child|completed|failed|cancelled|unknown_outcome': {
    queued: '已入队',
    running: '执行中',
    waiting_approval: '等待工具调用审批',
    waiting_user: '等待用户输入',
    waiting_child: '等待子任务完成',
    completed: '已完成',
    failed: '已失败',
    cancelled: '已取消',
    unknown_outcome: '结果未知，需要人工核对'
  },
  'pending|committed|failed|expired': {
    pending: '等待模型装载确认',
    committed: '已提交并启用',
    failed: '模型装载失败',
    expired: '启用请求已过期'
  },
  'fact|preference|event|summary': {
    fact: '稳定事实',
    preference: '用户偏好',
    event: '已发生事件',
    summary: '阶段摘要'
  },
  'chat|user|task': {
    chat: '对话抽取',
    user: '用户录入',
    task: '任务投影'
  },
  'claude|codex': {
    claude: 'Claude Code',
    codex: 'Codex CLI'
  },
  'working|waiting|completed|failed|cancelled|unknown': {
    working: '执行中',
    waiting: '等待中',
    completed: '已完成',
    failed: '已失败',
    cancelled: '已取消',
    unknown: '状态未知'
  },
  'unsupported|not_installed|pending_trust|installed|error': {
    unsupported: '当前平台或版本暂不支持',
    not_installed: '未安装监听',
    pending_trust: '已写入配置，等待用户在 CLI 审核信任',
    installed: '配置完整，等待有效信号验证',
    error: '配置缺失、损坏或同步失败'
  },
  'unsupported|not_installed|pending_trust|installed|active|error': {
    unsupported: '当前平台或版本暂不支持',
    not_installed: '未安装监听',
    pending_trust: '已写入配置，等待用户在 CLI 审核信任',
    installed: '配置完整，等待有效信号验证',
    active: '已收到有效信号，可以展示任务',
    error: '配置缺失、损坏或同步失败'
  },
  'submit|toolStart|toolEnd|wait|stop|interrupt|sessionEnd|failure': {
    submit: '用户提交新轮次',
    toolStart: '工具调用开始',
    toolEnd: '工具调用结束',
    wait: '等待用户操作',
    stop: '轮次正常结束',
    interrupt: '轮次被中断',
    sessionEnd: '会话结束',
    failure: '轮次明确失败'
  },
  'read|edit|run|search|other': {
    read: '读取',
    edit: '编辑',
    run: '运行命令',
    search: '搜索',
    other: '其他工具'
  },
  'pending|active|superseded|deleted': {
    pending: '待审核',
    active: '生效中',
    superseded: '已被新记忆替代',
    deleted: '已删除'
  },
  'active|superseded|deleted': {
    active: '生效中',
    superseded: '已被新记忆替代',
    deleted: '已删除'
  },
  'model|tool_workflow': {
    model: '模型循环执行',
    tool_workflow: '固定工具工作流执行'
  },
  'none|read|proposal|workspace-write|external': {
    none: '无副作用',
    read: '只读',
    proposal: '生成待审提案',
    'workspace-write': '写入工作区',
    external: '产生外部副作用'
  },
  'none|read|proposal|workspace-write|external|null': {
    none: '无副作用',
    read: '只读',
    proposal: '生成待审提案',
    'workspace-write': '写入工作区',
    external: '产生外部副作用',
    null: '工具尚未注册，无法判定'
  },
  'fail_with_questions|ask': {
    fail_with_questions: '存在歧义时返回问题并停止',
    ask: '通过提问工具询问用户'
  },
  'usd|tokens': {
    usd: '美元费用',
    tokens: 'Token 数量'
  },
  'idea_draft|prompt_draft|prompt_ready|generating|candidate_review|art_version_active|live2d_pending|blocked':
    {
      idea_draft: '构思中',
      prompt_draft: '提示词草稿编辑中',
      prompt_ready: '提示词已就绪',
      generating: '生图中',
      candidate_review: '候选图评审中',
      art_version_active: '已有生效立绘版本',
      live2d_pending: '等待进入 Live2D 制作',
      blocked: '流程已阻塞'
    },
  'preparation|layers|psd|rig|handoff_ready|handed_off': {
    preparation: '立绘准备',
    layers: '图层拆分',
    psd: 'PSD 处理',
    rig: '绑定',
    handoff_ready: '可交付',
    handed_off: '已交付'
  },
  'preparation|layers|rig': {
    preparation: '立绘准备文档',
    layers: '图层文档',
    rig: '绑定文档'
  },
  'character-brief/1': {
    'character-brief/1': '角色设定内容版本'
  },
  'provider-capabilities/1': {
    'provider-capabilities/1': '供应商能力声明版本'
  },
  'prompt-spec/2': {
    'prompt-spec/2': '提示词规格版本'
  },
  'generation-request/1': {
    'generation-request/1': '生图请求版本'
  },
  'error/1': {
    'error/1': '错误响应版本'
  },
  'health/1': {
    'health/1': '健康检查响应版本'
  },
  'sqlite/1': {
    'sqlite/1': '数据库结构版本'
  },
  'event/1': {
    'event/1': '领域事件版本'
  },
  'agent-chunk/2': {
    'agent-chunk/2': '智能体运行事件版本，携带会话消息投影元数据'
  },
  'append|replace|none': {
    append: '追加到会话消息序列',
    replace: '原位替换同运行更早的会话消息',
    none: '不产生会话消息'
  },
  'subagent-settled': {
    'subagent-settled': '子任务结算说明'
  },
  'user|imported|derived_confirmed': {
    user: '用户创建',
    imported: '外部导入',
    derived_confirmed: '由其他信息推导并经用户确认'
  },
  'user|vision-model|template|ai-suggestion|import|character-brief': {
    user: '用户手写',
    'vision-model': '视觉模型反推',
    template: '模板生成',
    'ai-suggestion': 'AI 建议采纳',
    import: '外部导入',
    'character-brief': '来自角色设定'
  },
  'prompt_version|art_version': {
    prompt_version: '基于提示词版本',
    art_version: '基于立绘版本'
  },
  'prompt_version|prompt_draft': {
    prompt_version: '基于提示词版本',
    prompt_draft: '基于提示词草稿'
  },
  prompt_version: {
    prompt_version: '来源固定为提示词版本'
  },
  'active|detached': {
    active: '生效中',
    detached: '已脱离'
  },
  'active|committed|superseded': {
    active: '编辑中',
    committed: '已提交为版本',
    superseded: '已被新草稿取代'
  },
  'active|pending_reapproval': {
    active: '生效中',
    pending_reapproval: '内容已变更，等待重新批准'
  },
  'generated|manual_upload|fork_seed': {
    generated: '模型生成',
    manual_upload: '用户上传',
    fork_seed: 'Fork 的初始版本'
  },
  'ready|applied|discarded': {
    ready: '可应用',
    applied: '已应用',
    discarded: '已丢弃'
  },
  'proposed|accepted|rejected|stale': {
    proposed: '等待处理',
    accepted: '已接受',
    rejected: '已拒绝',
    stale: '基线已变化而失效'
  },
  'ready|accepted|rejected|expired': {
    ready: '可选择',
    accepted: '已采纳',
    rejected: '已拒绝',
    expired: '已过期'
  },
  'queued|running|validation_pending|handoff_ready|failed|unknown_outcome': {
    queued: '已入队',
    running: '构建中',
    validation_pending: '等待阶段校验',
    handoff_ready: '校验通过，可交付',
    failed: '已失败',
    unknown_outcome: '结果未知，需要人工核对'
  },
  'preview_ready|accepted|rejected|stale|failed': {
    preview_ready: '预览已生成，等待处理',
    accepted: '已接受',
    rejected: '已拒绝',
    stale: '基线已变化而失效',
    failed: '已失败'
  },
  'queued|running|preview_ready|failed|stale': {
    queued: '已入队',
    running: '检查中',
    preview_ready: '预览已生成，等待决策',
    failed: '已失败',
    stale: '输入已变化而失效'
  },
  'pass|warning|blocker|incomplete': {
    pass: '通过',
    warning: '有警告',
    blocker: '存在阻塞项',
    incomplete: '信息不完整'
  },
  'acknowledge_warnings|accept_risk': {
    acknowledge_warnings: '已知悉警告并继续',
    accept_risk: '接受风险'
  },
  'pending|approved|denied|expired': {
    pending: '等待审批',
    approved: '已批准',
    denied: '已拒绝',
    expired: '已过期'
  },
  'log|progress|done|error': {
    log: '日志',
    progress: '进度更新',
    done: '完成',
    error: '错误'
  },
  'image/png|image/jpeg|image/webp': {
    'image/png': 'PNG 图片',
    'image/jpeg': 'JPEG 图片',
    'image/webp': 'WebP 图片'
  },
  'chat|image': {
    chat: '对话与视觉理解模型',
    image: '图像生成模型'
  },
  'openai-compatible|seedream|mock': {
    'openai-compatible': 'OpenAI 兼容协议',
    seedream: '火山 Seedream',
    mock: '测试用模拟实现'
  },
  'deepseek-chat|zhipu-vision|volcengine-ark|kimi-chat|qwen-chat|minimax-chat|custom': {
    'deepseek-chat': 'DeepSeek 固定预设',
    'zhipu-vision': '智谱固定预设',
    'volcengine-ark': '火山方舟固定预设',
    'kimi-chat': 'Kimi 固定预设',
    'qwen-chat': '通义千问固定预设',
    'minimax-chat': 'MiniMax 固定预设',
    custom: '自定义连接'
  },
  'deepseek-chat|zhipu-vision|volcengine-ark|kimi-chat|qwen-chat|minimax-chat|custom|null': {
    'deepseek-chat': 'DeepSeek 固定预设',
    'zhipu-vision': '智谱固定预设',
    'volcengine-ark': '火山方舟固定预设',
    'kimi-chat': 'Kimi 固定预设',
    'qwen-chat': '通义千问固定预设',
    'minimax-chat': 'MiniMax 固定预设',
    custom: '自定义连接',
    null: 'Mock 连接'
  },
  'binder|external_import': {
    binder: '内置绑定器构建',
    external_import: '外部模型导入'
  },
  'manual|ai': {
    manual: '手工操作',
    ai: 'AI 生成'
  },
  'applied|undone|discarded': {
    applied: '已应用',
    undone: '已撤销',
    discarded: '已丢弃'
  },
  'private_worker|hf_space': {
    private_worker: '本地私有工作进程',
    hf_space: 'Hugging Face Space'
  },
  'must|prefer|avoid': {
    must: '必须满足',
    prefer: '尽量满足',
    avoid: '需要避免'
  },
  'identity_reference|style_reference|outfit_reference|color_reference|background_reference|pose_reference|sketch|texture|other':
    {
      identity_reference: '角色身份参考',
      style_reference: '画风参考',
      outfit_reference: '服装参考',
      color_reference: '配色参考',
      background_reference: '背景参考',
      pose_reference: '姿势参考',
      sketch: '草图',
      texture: '材质参考',
      other: '其他用途'
    },
  'subject|face|hair|outfit|pose|composition|style|lighting|background|safety|negative|other': {
    subject: '主体与身份',
    face: '面部',
    hair: '发型',
    outfit: '服装',
    pose: '姿势与动作',
    composition: '构图与镜头',
    style: '画风与技法',
    lighting: '光线',
    background: '背景',
    safety: '安全与合规',
    negative: '负面约束',
    other: '其他'
  },
  'transparent|solid|scene|unspecified': {
    transparent: '透明背景',
    solid: '纯色背景',
    scene: '完整场景',
    unspecified: '不指定'
  },
  'portrait|square|landscape': {
    portrait: '竖幅',
    square: '方形',
    landscape: '横幅'
  },
  'none|full|truncated|ignored_no_image_input': {
    none: '未提供参考图',
    full: '参考图全部发送',
    truncated: '超出预算，部分参考图未发送',
    ignored_no_image_input: '模型不支持图片输入，参考图未发送'
  },
  'reference_budget_exceeded|references_ignored_no_image_input': {
    reference_budget_exceeded: '参考图数量超出预算',
    references_ignored_no_image_input: '模型不支持图片输入，已忽略参考图'
  },
  'info|warning|error|fatal': {
    info: '提示',
    warning: '警告',
    error: '错误',
    fatal: '致命错误'
  },
  'project|character|job|agent|system': {
    project: '艺术项目',
    character: '角色',
    job: '后台任务',
    agent: '智能体运行',
    system: '系统'
  },
  applied: { applied: '直接应用更新' },
  launch: { launch: '通过更新 launch 加载新模型' },
  replace: {
    replace: '替换指定块的文本'
  },
  setWeight: {
    setWeight: '调整指定块的权重'
  },
  add: {
    add: '新增提示词块'
  },
  remove: {
    remove: '移除指定块'
  },
  true: {
    true: '仅为 true，表示成功或可用'
  },
  '768': {
    768: '唯一支持的维度'
  },
  '1': {
    1: '唯一支持的格式版本'
  }
}
