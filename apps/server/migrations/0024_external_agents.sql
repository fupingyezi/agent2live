create table if not exists external_agents (
  id text primary key,
  app text not null check (app in ('claude', 'codex')),
  name text not null,
  version text,
  detection_status text not null check (detection_status in ('not_detected', 'detected')),
  process_status text not null check (process_status in ('stopped', 'running', 'unavailable')),
  connection_status text not null check (
    connection_status in ('disconnected', 'monitor_only', 'connected', 'incompatible', 'error')
  ),
  control_channels_json text not null default '[]',
  allowed_workspaces_json text not null default '[]',
  permissions_json text not null default '{}',
  monitor_enabled integer not null default 1 check (monitor_enabled in (0, 1)),
  query_forward_enabled integer not null default 0 check (query_forward_enabled in (0, 1)),
  summary_enabled integer not null default 0 check (summary_enabled in (0, 1)),
  enabled integer not null default 0 check (enabled in (0, 1)),
  row_version integer not null default 1 check (row_version >= 1),
  checked_at integer,
  created_at integer not null,
  updated_at integer not null,
  unique (app)
);

insert into external_agents
  (id, app, name, version, detection_status, process_status, connection_status,
   allowed_workspaces_json, permissions_json, monitor_enabled, query_forward_enabled,
   summary_enabled, enabled, row_version, checked_at, created_at, updated_at)
values
  ('xag_01J00000000000000000000000', 'claude', 'Claude Agent', null,
   'not_detected', 'stopped', 'disconnected', '[]', '{}', 1, 0, 0, 0, 1, null,
   cast(strftime('%s', 'now') as integer) * 1000, cast(strftime('%s', 'now') as integer) * 1000),
  ('xag_01J00000000000000000000001', 'codex', 'Codex', null,
   'not_detected', 'stopped', 'disconnected', '[]', '{}', 1, 0, 0, 0, 1, null,
   cast(strftime('%s', 'now') as integer) * 1000, cast(strftime('%s', 'now') as integer) * 1000);

create index if not exists external_agents_enabled on external_agents (enabled, app);
