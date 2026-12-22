-- External task monitoring now projects verified CLI hook signals. Old normalized-event
-- projections cannot be trusted under the versioned signal protocol, so rebuild the store.
drop table external_task_events;
drop table external_tasks;
drop table external_task_sources;

create table external_task_sources (
  source text primary key check (source in ('claude', 'codex')),
  enabled integer not null default 0 check (enabled in (0, 1)),
  installation_id text check (
    installation_id is null or length(installation_id) between 1 and 128
  ),
  config_state text not null default 'not_installed' check (
    config_state in ('unsupported', 'not_installed', 'pending_trust', 'installed', 'error')
  ),
  reason_code text check (reason_code is null or length(reason_code) between 1 and 128),
  ever_seen integer not null default 0 check (ever_seen in (0, 1)),
  last_sync_at integer,
  config_synced_at integer,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1),
  check (config_state <> 'installed' or installation_id is not null)
);

insert into external_task_sources (source, updated_at)
values
  ('claude', cast(strftime('%s', 'now') as integer) * 1000),
  ('codex', cast(strftime('%s', 'now') as integer) * 1000);

create table external_task_events (
  source text not null check (source in ('claude', 'codex')),
  installation_id text not null check (length(installation_id) between 1 and 128),
  event_id text not null check (length(event_id) between 1 and 128),
  delivery_id text not null check (length(delivery_id) between 8 and 128),
  external_run_id text check (
    external_run_id is null or length(external_run_id) between 1 and 128
  ),
  kind text not null check (
    kind in ('submit', 'toolStart', 'toolEnd', 'wait', 'stop', 'interrupt', 'sessionEnd', 'failure')
  ),
  received_at integer not null,
  observed_at integer not null,
  primary key (source, installation_id, event_id)
);

create index external_task_events_delivery
  on external_task_events (source, installation_id, delivery_id);

create index external_task_events_received_at
  on external_task_events (received_at);

create table external_tasks (
  id text primary key,
  source text not null check (source in ('claude', 'codex')),
  installation_id text not null check (length(installation_id) between 1 and 128),
  external_run_id text not null check (length(external_run_id) between 1 and 128),
  session_key text not null check (length(session_key) between 1 and 128),
  turn_key text check (turn_key is null or length(turn_key) between 1 and 128),
  turn_reliable integer not null default 0 check (turn_reliable in (0, 1)),
  event_id text not null check (length(event_id) between 1 and 128),
  project_label text not null check (length(project_label) between 1 and 200),
  activity_label text check (activity_label is null or length(activity_label) between 1 and 200),
  status text not null check (
    status in ('working', 'waiting', 'completed', 'failed', 'cancelled', 'unknown')
  ),
  started_at integer not null check (started_at >= 0),
  updated_at integer not null check (updated_at >= 0),
  duration_ms integer not null check (duration_ms >= 0),
  first_seen_at integer not null,
  last_event_at integer not null,
  last_observed_at integer not null,
  completed_at integer,
  closed_at integer,
  boot_id text not null check (length(boot_id) between 1 and 64),
  row_version integer not null default 1 check (row_version >= 1),
  unique (source, external_run_id)
);

create index external_tasks_source_active
  on external_tasks (source, installation_id, status, last_event_at desc);

create index external_tasks_session
  on external_tasks (source, installation_id, session_key, status, last_event_at desc);

create index external_tasks_retention
  on external_tasks (last_event_at);
