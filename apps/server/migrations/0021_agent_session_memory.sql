-- Session memory is a derived projection; original runs, events and assets remain authoritative.
create table agent_session_memory (
  session_id text primary key references agent_sessions(id) on delete cascade,
  through_run_id text not null,
  source_hash text not null check (length(source_hash) = 64),
  summary_json text not null,
  facts_json text not null,
  summary_run_id text,
  token_count integer not null check (token_count >= 0),
  created_at integer not null,
  updated_at integer not null
);

create table agent_session_images (
  session_id text not null references agent_sessions(id) on delete cascade,
  asset_id text not null,
  run_id text not null references agent_runs(id) on delete cascade,
  kind text not null,
  description text not null,
  layer_ids_json text not null,
  created_at integer not null,
  primary key (session_id, asset_id)
);

create index agent_session_images_recent
  on agent_session_images (session_id, created_at desc);

alter table agent_sessions add column session_memory_failures integer not null default 0;
