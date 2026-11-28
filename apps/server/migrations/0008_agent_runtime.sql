create table if not exists agent_sessions (
  id text primary key,
  created_at integer not null
);

create table if not exists agent_runs (
  id text primary key,
  session_id text not null references agent_sessions(id),
  parent_run_id text,
  definition_id text not null,
  definition_version text not null,
  scope_kind text not null,
  scope_id text not null,
  status text not null check (
    status in ('queued','running','waiting_approval','waiting_user','waiting_child',
               'completed','failed','cancelled','unknown_outcome')
  ),
  input_hash text not null,
  context_json text not null,
  provider_connection_id text,
  provider_model_id text,
  idempotency_key text not null,
  output_json text,
  error_code text,
  created_at integer not null,
  finished_at integer
);

create unique index if not exists agent_runs_idempotency_key on agent_runs (idempotency_key);
create index if not exists agent_runs_status on agent_runs (status);

create table if not exists agent_events (
  run_id text not null references agent_runs(id),
  seq integer not null,
  event_id text not null,
  parent_run_id text,
  schema_version text not null,
  event_hash text not null,
  kind text not null,
  payload_json text not null,
  emitted_at integer not null,
  primary key (run_id, seq)
);

create unique index if not exists agent_events_event_id on agent_events (event_id);

create table if not exists agent_messages (
  run_id text not null references agent_runs(id),
  ordinal integer not null,
  role text not null,
  content_json text not null,
  created_at integer not null,
  primary key (run_id, ordinal)
);

create table if not exists agent_tool_invocations (
  id text primary key,
  run_id text not null references agent_runs(id),
  tool_id text not null,
  tool_version text not null,
  call_id text not null,
  input_hash text not null,
  output_hash text,
  status text not null check (status in ('prepared','pending_approval','started','succeeded','failed','denied')),
  error_code text,
  policy_rule text,
  started_at integer not null,
  finished_at integer
);

create index if not exists agent_tool_invocations_run on agent_tool_invocations (run_id, started_at);

create table if not exists agent_approvals (
  id text primary key,
  run_id text not null references agent_runs(id),
  tool_call_record_id text not null,
  tool_id text not null,
  status text not null check (status in ('pending','approved','denied','expired')),
  created_at integer not null,
  resolved_at integer
);

create index if not exists agent_approvals_run on agent_approvals (run_id, status);
