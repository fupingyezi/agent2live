-- 生图请求统一到 generationId 后保留旧请求哈希；不可变原画来源仍引用旧哈希，核对与重复运行依赖该对照。
alter table generation_jobs add column legacy_request_hash text check (
  legacy_request_hash is null or length(legacy_request_hash) = 64
);
