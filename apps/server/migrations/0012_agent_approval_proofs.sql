alter table agent_approvals add column tool_call_id text not null default '';
alter table agent_approvals add column requires_proof integer not null default 0;
alter table agent_approvals add column input_hash text;
alter table agent_approvals add column state_hash text;
alter table agent_approvals add column content_hash text;

create table if not exists agent_approval_proofs (
  id text primary key,
  approval_id text not null references agent_approvals(id),
  tool_call_id text not null,
  state_hash text not null,
  content_hash text not null,
  status text not null check (status in ('minted','consumed','expired')),
  created_at integer not null,
  expires_at integer not null,
  consumed_at integer
);

create index if not exists agent_approval_proofs_approval on agent_approval_proofs (approval_id, status);

create unique index if not exists agent_approval_proofs_approval_once on agent_approval_proofs (approval_id);
