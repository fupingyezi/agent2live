-- 导入的 PSD 以内容寻址保存，图层元数据来自解析结果而不是原始字节。
-- 时间均为 Unix ms；同一 sha256 只登记一次，尺寸和图层数在写入时即受约束。
create table live2d_psd_assets (
  id text primary key,
  sha256 text not null unique check (length(sha256) = 64),
  byte_size integer not null check (byte_size >= 0),
  storage_key text not null unique,
  width integer not null check (width > 0),
  height integer not null check (height > 0),
  layer_count integer not null check (layer_count between 1 and 256),
  metadata_json text not null,
  created_at integer not null
);
create index ix_live2d_psd_assets_created on live2d_psd_assets (created_at);
