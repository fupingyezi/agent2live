alter table agent_runs add column caused_by_run_id text;
alter table agent_runs add column lease_owner text;
alter table agent_runs add column lease_expires_at integer;

create index if not exists agent_runs_session on agent_runs (session_id, created_at);
create index if not exists agent_runs_lease on agent_runs (lease_expires_at);
