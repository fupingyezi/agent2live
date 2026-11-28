alter table agent_runs add column parent_session_id text;
alter table agent_runs add column depth integer not null default 0;
alter table agent_runs add column workflow_name text;

create index if not exists agent_runs_parent on agent_runs (parent_run_id, created_at);

create table if not exists agent_child_results (
  id text primary key,
  workflow_run_id text not null references agent_runs(id),
  child_run_id text not null references agent_runs(id),
  definition_id text not null,
  result_schema text not null,
  result_hash text,
  payload_json text,
  novelty text not null check (novelty in ('new', 'duplicate', 'not_applicable')),
  created_at integer not null
);

create index if not exists agent_child_results_workflow on agent_child_results (workflow_run_id, created_at);
