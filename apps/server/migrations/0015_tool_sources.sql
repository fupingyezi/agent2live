create table if not exists tool_sources (
  id text primary key,
  kind text not null check (kind in ('mcp-stdio')),
  config_json text not null,
  status text not null check (status in ('healthy','unavailable')),
  created_at integer not null,
  updated_at integer not null
);

create table if not exists tool_definitions (
  id text primary key,
  source_id text not null references tool_sources(id),
  tool_name text not null,
  model_name text not null,
  schema_hash text not null,
  approved_schema_hash text,
  risk text not null check (risk in ('read','network','local_write','high_risk')),
  status text not null check (status in ('pending_reapproval','approved','disabled')),
  created_at integer not null,
  updated_at integer not null,
  unique (source_id, model_name)
);
