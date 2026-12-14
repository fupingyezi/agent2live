-- External tasks are projections of normalized events. No transcript parsing or process polling.
create table external_task_events (
  source text not null check (source in ('claude', 'codex')),
  event_id text not null check (length(event_id) between 1 and 128),
  external_run_id text not null check (length(external_run_id) between 1 and 128),
  received_at integer not null,
  primary key (source, event_id)
);

create table external_tasks (
  id text primary key,
  source text not null check (source in ('claude', 'codex')),
  external_run_id text not null check (length(external_run_id) between 1 and 128),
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
  completed_at integer,
  row_version integer not null default 1 check (row_version >= 1),
  unique (source, external_run_id)
);

create index external_tasks_status_activity
  on external_tasks (status, updated_at desc, source, external_run_id);

create table external_task_sources (
  source text primary key check (source in ('claude', 'codex')),
  last_event_cursor text,
  last_sync_at integer,
  available integer not null default 0 check (available in (0, 1)),
  reason_code text,
  row_version integer not null default 1 check (row_version >= 1)
);

create table pet_monitor_settings (
  pet_id text primary key references pets(id) on delete cascade,
  status_bar_enabled integer not null default 0 check (status_bar_enabled in (0, 1)),
  complete_alert_enabled integer not null default 0 check (complete_alert_enabled in (0, 1)),
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1)
);
