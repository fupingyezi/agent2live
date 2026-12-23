-- 固定预设分类随连接持久化，自定义连接不再按 Base URL 被推断成固定预设。
alter table provider_connections add column preset_id text check (
  preset_id is null or preset_id in (
    'deepseek-chat',
    'zhipu-vision',
    'volcengine-ark',
    'kimi-chat',
    'qwen-chat',
    'minimax-chat',
    'custom'
  )
);
