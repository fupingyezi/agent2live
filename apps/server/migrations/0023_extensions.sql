create table if not exists mcp_servers (
  id text primary key,
  name text not null,
  transport text not null check (transport in ('stdio', 'http', 'sse')),
  source text not null default 'custom' check (source in ('builtin', 'custom')),
  config_json text not null,
  connection_status text not null check (
    connection_status in ('pending', 'connected', 'failed', 'needs_auth')
  ),
  lifecycle text not null default 'active' check (lifecycle in ('active', 'deleted')),
  row_version integer not null default 1 check (row_version >= 1),
  created_at integer not null,
  updated_at integer not null
);

insert into mcp_servers
  (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
select
  id,
  id,
  substr(kind, 5),
  'custom',
  config_json,
  case status when 'healthy' then 'connected' else 'failed' end,
  'active',
  1,
  created_at,
  updated_at
from tool_sources;

create table if not exists mcp_tools (
  id text primary key,
  server_id text not null references mcp_servers(id),
  name text not null,
  schema_hash text not null,
  approved_schema_hash text,
  risk text not null check (risk in ('read', 'network', 'local_write', 'high_risk')),
  status text not null check (status in ('pending_reapproval', 'approved', 'disabled')),
  created_at integer not null,
  updated_at integer not null,
  unique (server_id, name)
);

insert into mcp_tools
  (id, server_id, name, schema_hash, approved_schema_hash, risk, status, created_at, updated_at)
select id, source_id, tool_name, schema_hash, approved_schema_hash, risk, status, created_at, updated_at
from tool_definitions;

drop table tool_definitions;
drop table tool_sources;

create index if not exists mcp_tools_server on mcp_tools (server_id, status);

create table if not exists custom_tools (
  id text primary key,
  current_version_id text,
  status text not null check (status in ('ready', 'invalid', 'deleted')),
  row_version integer not null default 1 check (row_version >= 1),
  created_at integer not null,
  updated_at integer not null
);

create table if not exists custom_tool_versions (
  id text primary key,
  tool_id text not null references custom_tools(id) on delete restrict,
  version text not null,
  name text not null,
  description text not null,
  manifest_json text not null,
  input_schema_json text not null,
  content_hash text not null check (length(content_hash) = 64),
  side_effect text not null check (side_effect in ('read', 'proposal', 'workspace-write', 'external')),
  approval text not null check (approval in ('never', 'policy', 'always')),
  created_at integer not null,
  unique (tool_id, version),
  unique (tool_id, content_hash)
);

create table if not exists pet_extension_settings (
  extension_kind text not null check (extension_kind in ('tool', 'mcp', 'skill')),
  extension_id text not null,
  version text not null default '',
  content_hash text not null,
  enabled integer not null default 0 check (enabled in (0, 1)),
  row_version integer not null default 1 check (row_version >= 1),
  updated_at integer not null,
  primary key (extension_kind, extension_id, version)
);

alter table agent_skills add column source text not null default 'builtin'
  check (source in ('builtin', 'custom'));
alter table agent_skills add column included_in_pet integer not null default 0
  check (included_in_pet in (0, 1));
alter table agent_skills add column model_invocable integer not null default 1
  check (model_invocable in (0, 1));
alter table agent_skills add column user_invocable integer not null default 1
  check (user_invocable in (0, 1));
alter table agent_skills add column lifecycle text not null default 'active'
  check (lifecycle in ('active', 'deleted'));
