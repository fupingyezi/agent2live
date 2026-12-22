create table agent_web_binding (
  singleton integer primary key check (singleton = 1),
  model_name text not null,
  schema_hash text not null,
  server_hash text not null
);

create table agent_web_sources (
  run_id text not null references agent_runs(id) on delete cascade,
  source_id text not null,
  call_id text not null,
  title text not null,
  url text not null,
  summary text not null,
  retrieved_at integer not null,
  primary key (run_id, source_id)
);
