create table if not exists agent_run_inputs (
  id text primary key,
  run_id text not null references agent_runs(id),
  kind text not null check (kind in ('steer','inject')),
  text text not null,
  status text not null check (status in ('queued','claimed','consumed')),
  created_at integer not null,
  claimed_at integer
);

create index if not exists agent_run_inputs_queue
  on agent_run_inputs (run_id, status, created_at);
