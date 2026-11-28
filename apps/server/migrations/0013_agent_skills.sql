create table if not exists agent_skills (
  id text not null,
  version text not null,
  hash text not null,
  manifest_json text not null,
  status text not null check (status in ('active','pending_reapproval')),
  created_at integer not null,
  primary key (id, version)
);

create table if not exists agent_skill_bindings (
  id text primary key,
  run_id text not null references agent_runs(id),
  skill_id text not null,
  skill_version text not null,
  skill_hash text not null,
  status text not null check (status in ('active','pending_reapproval')),
  created_at integer not null
);

create index if not exists agent_skill_bindings_run on agent_skill_bindings (run_id, created_at);
