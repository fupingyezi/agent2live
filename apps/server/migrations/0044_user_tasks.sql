-- The host supplies the scope. No link to external process projections.
create table user_tasks (
  id text primary key,
  scope_kind text not null check (scope_kind in ('pet','project','debug')),
  scope_id text not null,
  title text not null check (length(trim(title)) between 1 and 160),
  steps_json text not null check (json_valid(steps_json)),
  status text not null check (status in ('open','done','cancelled')),
  row_version integer not null default 1 check (row_version > 0),
  created_at integer not null,
  updated_at integer not null
);

create index user_tasks_scope on user_tasks(scope_kind, scope_id, created_at desc, id desc);

-- One pending slot per reminder coalesces occurrences across sleep and process restarts.
create table user_task_reminders (
  id text primary key,
  task_id text not null unique references user_tasks(id) on delete cascade,
  local_time text not null,
  timezone text not null,
  repeat_rule text not null check (repeat_rule in ('once','daily','weekly')),
  next_at integer,
  pending_at integer
);

create index user_task_reminders_due on user_task_reminders(next_at) where next_at is not null;

create view user_task_owners as
  select 'pet' as kind,id from pets where deleted_at is null
  union all select 'project',id from art_projects where deleted_at is null
  union all select 'debug',id from agent_sessions where archived_at is null;
