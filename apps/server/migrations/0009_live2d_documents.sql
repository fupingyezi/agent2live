-- Live2D production projects own versioned editable documents. Times are Unix ms.
create table live2d_projects (
  id text primary key,
  art_project_id text not null references art_projects(id) on delete restrict,
  title text not null check (length(title) between 1 and 100),
  active_version_id text references live2d_project_versions(id) on delete restrict deferrable initially deferred,
  created_at integer not null,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1)
);
create index ix_live2d_projects_art_project on live2d_projects (art_project_id, created_at);

create table live2d_project_versions (
  id text primary key,
  live2d_project_id text not null references live2d_projects(id) on delete restrict,
  parent_version_id text references live2d_project_versions(id) on delete restrict,
  source_art_version_id text not null references art_versions(id) on delete restrict,
  version_number integer not null check (version_number >= 1),
  stage text not null check (
    stage in ('preparation','layers','psd','rig','handoff_ready','handed_off')
  ),
  created_at integer not null,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1),
  unique (live2d_project_id, version_number)
);
create index ix_live2d_project_versions_project on live2d_project_versions (live2d_project_id, created_at);
create index ix_live2d_project_versions_source on live2d_project_versions (live2d_project_id, source_art_version_id);
create index ix_live2d_project_versions_parent on live2d_project_versions (parent_version_id);

create table live2d_documents (
  id text primary key,
  live2d_project_version_id text not null references live2d_project_versions(id) on delete restrict,
  kind text not null check (kind in ('preparation','layers','rig')),
  state_json text not null,
  content_hash text not null check (length(content_hash) = 64),
  created_at integer not null,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1),
  unique (live2d_project_version_id, kind)
);
create index ix_live2d_documents_version on live2d_documents (live2d_project_version_id);

create table live2d_edit_runs (
  id text primary key,
  agent_run_id text not null unique references agent_runs(id) on delete restrict,
  document_id text not null references live2d_documents(id) on delete restrict,
  base_row_version integer not null check (base_row_version >= 1),
  base_content_hash text not null check (length(base_content_hash) = 64),
  intent text not null check (length(intent) between 1 and 4000),
  operation_source text not null check (operation_source in ('manual','ai')),
  proposal_schema text not null check (length(proposal_schema) between 1 and 200),
  proposal_hash text not null check (length(proposal_hash) = 64),
  context_json text not null default '{}',
  candidate_state_json text,
  before_asset_ids_json text not null default '[]',
  after_asset_ids_json text not null default '[]',
  evidence_json text not null default '{}',
  status text not null check (
    status in ('preview_ready','accepted','rejected','stale','failed')
  ),
  created_at integer not null,
  finished_at integer
);
create index ix_live2d_edit_runs_document on live2d_edit_runs (document_id, created_at);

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

create table model_builds (
  id text primary key,
  live2d_project_version_id text not null references live2d_project_versions(id) on delete restrict,
  source_kind text not null check (source_kind in ('binder','external_import')),
  -- PSD 文件由图层导入资产表承载（assets 只收可渲染图片），该引用由构建服务在冻结时校验。
  binding_ready_psd_asset_id text,
  preparation_document_hash text not null check (length(preparation_document_hash) = 64),
  layer_state_json text not null,
  rig_state_json text not null,
  canvas_transform_json text not null,
  input_manifest_json text not null,
  input_hash text not null check (length(input_hash) = 64),
  model_manifest_hash text check (model_manifest_hash is null or length(model_manifest_hash) = 64),
  binder_version text not null check (length(binder_version) between 1 and 100),
  status text not null check (
    status in ('queued','running','validation_pending','handoff_ready','failed','unknown_outcome')
  ),
  stage_validation_json text not null default '{}',
  job_id text not null references jobs(id) on delete restrict,
  row_version integer not null default 1 check (row_version >= 1),
  created_at integer not null,
  finished_at integer,
  check (
    (source_kind = 'binder'
      and binding_ready_psd_asset_id is not null
      and model_manifest_hash is null)
    or
    (source_kind = 'external_import'
      and binding_ready_psd_asset_id is null
      and model_manifest_hash is not null)
  )
);
create index ix_model_builds_version on model_builds (live2d_project_version_id, created_at);
create index ix_model_builds_job on model_builds (job_id);

create table model_bundles (
  id text primary key,
  sha256 text not null unique check (length(sha256) = 64),
  byte_size integer not null check (byte_size >= 0),
  storage_key text not null unique,
  entry text not null check (length(entry) between 1 and 500),
  created_at integer not null
);

create table model_artifacts (
  id text primary key,
  model_build_id text not null unique references model_builds(id) on delete restrict,
  bundle_id text not null references model_bundles(id) on delete restrict,
  entry text not null check (length(entry) between 1 and 500),
  content_digest text not null check (length(content_digest) = 64),
  moc_version integer not null check (moc_version >= 0),
  cubism_core_version text not null check (length(cubism_core_version) between 1 and 100),
  runtime_version text not null check (length(runtime_version) between 1 and 100),
  capabilities_json text not null,
  handed_off_at integer,
  handoff_target text check (handoff_target is null or handoff_target = 'pet'),
  check (
    (handed_off_at is null and handoff_target is null)
    or (handed_off_at is not null and handoff_target is not null)
  )
);
create index ix_model_artifacts_bundle on model_artifacts (bundle_id);

-- The active version pointer must stay inside the owning project.
create trigger trg_live2d_projects_active_version_insert
before insert on live2d_projects
when new.active_version_id is not null
 and not exists (
   select 1 from live2d_project_versions
   where id = new.active_version_id and live2d_project_id = new.id
 )
begin select raise(abort, 'LIVE2D_ACTIVE_VERSION_MISMATCH'); end;

create trigger trg_live2d_projects_active_version_update
before update of active_version_id on live2d_projects
when new.active_version_id is not null
 and not exists (
   select 1 from live2d_project_versions
   where id = new.active_version_id and live2d_project_id = new.id
 )
begin select raise(abort, 'LIVE2D_ACTIVE_VERSION_MISMATCH'); end;

create trigger trg_live2d_projects_owner_immutable
before update of art_project_id, created_at on live2d_projects
begin select raise(abort, 'LIVE2D_PROJECT_IMMUTABLE'); end;

-- A version's source ArtVersion must belong to the Live2D project's ArtProject.
create trigger trg_live2d_project_versions_source_matches
before insert on live2d_project_versions
when (select art_project_id from art_versions where id = new.source_art_version_id)
  is not (select art_project_id from live2d_projects where id = new.live2d_project_id)
begin select raise(abort, 'LIVE2D_SOURCE_MISMATCH'); end;

create trigger trg_live2d_project_versions_parent_same_project
before insert on live2d_project_versions
when new.parent_version_id is not null
 and (select live2d_project_id from live2d_project_versions where id = new.parent_version_id)
   is not new.live2d_project_id
begin select raise(abort, 'LIVE2D_PARENT_MISMATCH'); end;

create trigger trg_live2d_project_versions_binding_immutable
before update of live2d_project_id, parent_version_id, source_art_version_id, version_number, created_at
on live2d_project_versions
begin select raise(abort, 'LIVE2D_VERSION_IMMUTABLE'); end;

-- A document belongs to exactly one version and keeps its kind for life.
create trigger trg_live2d_documents_owner_exists
before insert on live2d_documents
when not exists (
  select 1 from live2d_project_versions where id = new.live2d_project_version_id
)
begin select raise(abort, 'LIVE2D_DOCUMENT_OWNER_NOT_FOUND'); end;

create trigger trg_live2d_documents_kind_immutable
before update of kind on live2d_documents
begin select raise(abort, 'LIVE2D_DOCUMENT_KIND_IMMUTABLE'); end;

create trigger trg_live2d_documents_owner_immutable
before update of live2d_project_version_id on live2d_documents
begin select raise(abort, 'LIVE2D_DOCUMENT_OWNER_IMMUTABLE'); end;

-- A candidate may only cite one completed Harness run scoped to the same document.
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

-- Operations form a per-document chain; AI operations must reference a run on that document.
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

-- Build inputs are frozen at creation; only progress and validation fields may change.
create trigger trg_model_builds_frozen_inputs
before update on model_builds
when new.live2d_project_version_id is not old.live2d_project_version_id
  or new.source_kind is not old.source_kind
  or new.binding_ready_psd_asset_id is not old.binding_ready_psd_asset_id
  or new.preparation_document_hash is not old.preparation_document_hash
  or new.layer_state_json is not old.layer_state_json
  or new.rig_state_json is not old.rig_state_json
  or new.canvas_transform_json is not old.canvas_transform_json
  or new.input_manifest_json is not old.input_manifest_json
  or new.input_hash is not old.input_hash
  or new.model_manifest_hash is not old.model_manifest_hash
  or new.binder_version is not old.binder_version
  or new.job_id is not old.job_id
  or new.created_at is not old.created_at
begin select raise(abort, 'MODEL_BUILD_IMMUTABLE'); end;

create trigger trg_model_builds_no_delete
before delete on model_builds
begin select raise(abort, 'MODEL_BUILD_IMMUTABLE'); end;
