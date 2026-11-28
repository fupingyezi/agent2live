create table if not exists agent_sandbox_runs (
  id text primary key,
  run_id text not null references agent_runs(id),
  backend text not null,
  profile_version text not null,
  runner_version text not null,
  script_hash text not null,
  input_hashes_json text not null,
  status text not null check (
    status in ('succeeded','failed','timeout','limit_exceeded','manifest_invalid','unavailable')
  ),
  exit_code integer,
  signal text,
  duration_ms integer not null,
  stdout_digest text,
  stderr_digest text,
  manifest_json text,
  created_at integer not null
);

create index if not exists agent_sandbox_runs_run on agent_sandbox_runs (run_id, created_at);
