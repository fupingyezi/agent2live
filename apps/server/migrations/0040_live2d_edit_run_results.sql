-- Allow one AgentRun to record multiple result candidates (e.g. one per layer state)
-- while keeping legacy candidates keyed by the default result id.
-- The edit operations table references edit runs with ON DELETE RESTRICT, so it is
-- temporarily detached and rebuilt around the parent swap to preserve existing rows.
pragma defer_foreign_keys = on;

create table live2d_edit_operations_backup as
select
  id, document_id, sequence, before_state_json, after_state_json, before_hash, after_hash,
  source, edit_run_id, status, result_row_version, created_at, undone_at
from live2d_edit_operations;

drop table live2d_edit_operations;

create table live2d_edit_runs_new (
  id text primary key,
  agent_run_id text not null references agent_runs(id) on delete restrict,
  document_id text not null references live2d_documents(id) on delete restrict,
  base_row_version integer not null check (base_row_version >= 1),
  base_content_hash text not null check (length(base_content_hash) = 64),
  intent text not null check (length(intent) between 1 and 4000),
  operation_source text not null check (operation_source in ('manual','ai')),
  proposal_schema text not null check (length(proposal_schema) between 1 and 200),
  proposal_hash text not null check (length(proposal_hash) = 64),
  context_json text not null default '{}',
  candidate_state_json text,
  candidate_operations_json text,
  result_id text not null default 'default',
  before_asset_ids_json text not null default '[]',
  after_asset_ids_json text not null default '[]',
  evidence_json text not null default '{}',
  status text not null check (
    status in ('preview_ready','accepted','rejected','stale','failed')
  ),
  created_at integer not null,
  finished_at integer,
  unique (agent_run_id, result_id)
);

insert into live2d_edit_runs_new
  (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
   operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
   before_asset_ids_json, after_asset_ids_json, evidence_json, status, created_at, finished_at,
   result_id, candidate_operations_json)
select
  id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
  operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
  before_asset_ids_json, after_asset_ids_json, evidence_json, status, created_at, finished_at,
  'default', null
from live2d_edit_runs;

drop table live2d_edit_runs;
alter table live2d_edit_runs_new rename to live2d_edit_runs;

create index ix_live2d_edit_runs_document on live2d_edit_runs (document_id, created_at);

create trigger trg_live2d_edit_runs_agent_run_insert
before insert on live2d_edit_runs
when not exists (
  select 1 from agent_runs
  where id = new.agent_run_id
    and status = 'completed'
    and scope_kind = 'live2dDocument'
    and scope_id = new.document_id
)
begin select raise(abort, 'LIVE2D_AGENT_RUN_NOT_COMPLETED'); end;

create trigger trg_live2d_edit_runs_identity_immutable
before update of agent_run_id, document_id on live2d_edit_runs
begin select raise(abort, 'LIVE2D_EDIT_RUN_IMMUTABLE'); end;

create table live2d_edit_operations (
  id text primary key,
  document_id text not null references live2d_documents(id) on delete restrict,
  sequence integer not null check (sequence >= 1),
  before_state_json text not null,
  after_state_json text not null,
  before_hash text not null check (length(before_hash) = 64),
  after_hash text not null check (length(after_hash) = 64),
  source text not null check (source in ('manual','ai')),
  edit_run_id text references live2d_edit_runs(id) on delete restrict,
  status text not null check (status in ('applied','undone','discarded')),
  result_row_version integer not null check (result_row_version >= 1),
  created_at integer not null,
  undone_at integer,
  unique (document_id, sequence)
);

insert into live2d_edit_operations
  (id, document_id, sequence, before_state_json, after_state_json, before_hash, after_hash,
   source, edit_run_id, status, result_row_version, created_at, undone_at)
select
  id, document_id, sequence, before_state_json, after_state_json, before_hash, after_hash,
  source, edit_run_id, status, result_row_version, created_at, undone_at
from live2d_edit_operations_backup;

drop table live2d_edit_operations_backup;

create trigger trg_live2d_edit_operations_sequence_positive
before insert on live2d_edit_operations
when new.sequence < 1
begin select raise(abort, 'LIVE2D_OPERATION_SEQUENCE_INVALID'); end;

create trigger trg_live2d_edit_operations_run_document_insert
before insert on live2d_edit_operations
when new.edit_run_id is not null
 and not exists (
   select 1 from live2d_edit_runs
   where id = new.edit_run_id and document_id = new.document_id
 )
begin select raise(abort, 'LIVE2D_EDIT_RUN_DOCUMENT_MISMATCH'); end;

create trigger trg_live2d_edit_operations_document_immutable
before update of document_id on live2d_edit_operations
begin select raise(abort, 'LIVE2D_OPERATION_DOCUMENT_IMMUTABLE'); end;

create trigger trg_live2d_edit_operations_run_document_update
before update of edit_run_id on live2d_edit_operations
when new.edit_run_id is not null
 and not exists (
   select 1 from live2d_edit_runs
   where id = new.edit_run_id and document_id = new.document_id
 )
begin select raise(abort, 'LIVE2D_EDIT_RUN_DOCUMENT_MISMATCH'); end;
