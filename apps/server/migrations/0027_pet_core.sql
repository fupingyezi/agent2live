-- Pet-owned rows are isolated by pet and model artifact. Only one non-deleted pet may run.
create table pets (
  id text primary key,
  name text not null check (length(trim(name)) between 1 and 100),
  character_id text not null references characters(id) on delete restrict,
  active_model_id text references model_artifacts(id) on delete restrict,
  avatar_asset_id text references assets(id) on delete set null,
  window_config_json text not null check (json_valid(window_config_json)),
  enabled integer not null default 0 check (enabled in (0, 1)),
  last_started_at integer,
  deleted_at integer,
  created_at integer not null,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1)
);

create unique index pets_one_enabled
  on pets (enabled)
  where enabled = 1 and deleted_at is null;

create index pets_display_order
  on pets (enabled desc, last_started_at desc, created_at asc)
  where deleted_at is null;

create table persona_versions (
  id text primary key,
  pet_id text not null references pets(id) on delete restrict,
  model_artifact_id text not null references model_artifacts(id) on delete restrict,
  character_brief_version_id text not null references character_brief_versions(id) on delete restrict,
  overrides_json text not null check (json_valid(overrides_json)),
  persona_json text not null check (json_valid(persona_json)),
  prompt_hash text not null check (
    length(prompt_hash) = 64 and prompt_hash not glob '*[^0-9a-f]*'
  ),
  created_at integer not null
);

create index persona_versions_pet_model
  on persona_versions (pet_id, model_artifact_id, created_at desc);

create table memory_spaces (
  id text primary key,
  pet_id text not null references pets(id) on delete restrict,
  model_artifact_id text not null references model_artifacts(id) on delete restrict,
  namespace text not null default 'character' check (length(trim(namespace)) between 1 and 100),
  created_at integer not null,
  row_version integer not null default 1 check (row_version >= 1),
  unique (pet_id, model_artifact_id, namespace)
);

create table runtime_bindings (
  id text primary key,
  pet_id text not null references pets(id) on delete restrict,
  model_artifact_id text not null references model_artifacts(id) on delete restrict,
  persona_version_id text not null references persona_versions(id) on delete restrict,
  motion_map_json text not null check (json_valid(motion_map_json)),
  provider_connection_id text references provider_connections(id) on delete restrict,
  memory_space_id text not null references memory_spaces(id) on delete restrict,
  chat_mode text not null check (chat_mode in ('direct', 'forward', 'agent')),
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1),
  unique (pet_id, model_artifact_id)
);

create index runtime_bindings_pet on runtime_bindings (pet_id, updated_at desc);

create table pet_launches (
  id text primary key,
  pet_id text not null references pets(id) on delete restrict,
  binding_id text not null references runtime_bindings(id) on delete restrict,
  artifact_hash text not null check (
    length(artifact_hash) = 64 and artifact_hash not glob '*[^0-9a-f]*'
  ),
  status text not null check (status in ('pending', 'committed', 'failed', 'expired')),
  expires_at integer not null,
  error_code text,
  created_at integer not null,
  committed_at integer,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1),
  check (
    (status = 'committed' and committed_at is not null)
    or (status <> 'committed' and committed_at is null)
  )
);

create unique index pet_launches_one_pending
  on pet_launches (pet_id)
  where status = 'pending';

create index pet_launches_pet_status
  on pet_launches (pet_id, status, created_at desc);

-- Persona snapshots are insert-only; changing persona inputs requires a new version.
create trigger trg_persona_versions_immutable_update
before update on persona_versions
begin
  select raise(abort, 'PERSONA_VERSION_IMMUTABLE');
end;

create trigger trg_persona_versions_immutable_delete
before delete on persona_versions
begin
  select raise(abort, 'PERSONA_VERSION_IMMUTABLE');
end;

-- The active model pointer must always resolve through a binding owned by the same Pet.
create trigger trg_pets_active_model_binding_insert
before insert on pets
when new.active_model_id is not null
 and not exists (
   select 1 from runtime_bindings
   where pet_id = new.id and model_artifact_id = new.active_model_id
 )
begin
  select raise(abort, 'PET_ACTIVE_MODEL_BINDING_MISMATCH');
end;

create trigger trg_pets_active_model_binding_update
before update of active_model_id on pets
when new.active_model_id is not null
 and not exists (
   select 1 from runtime_bindings
   where pet_id = new.id and model_artifact_id = new.active_model_id
 )
begin
  select raise(abort, 'PET_ACTIVE_MODEL_BINDING_MISMATCH');
end;

create trigger trg_runtime_bindings_active_model_update
before update of pet_id, model_artifact_id on runtime_bindings
when exists (
  select 1 from pets
  where id = old.pet_id
    and active_model_id is not null
    and (
      new.pet_id is not old.pet_id
      or new.model_artifact_id is not old.model_artifact_id
    )
)
begin
  select raise(abort, 'PET_ACTIVE_MODEL_BINDING_MISMATCH');
end;

create trigger trg_runtime_bindings_active_model_delete
before delete on runtime_bindings
when exists (
  select 1 from pets
  where id = old.pet_id and active_model_id = old.model_artifact_id
)
begin
  select raise(abort, 'PET_ACTIVE_MODEL_BINDING_MISMATCH');
end;

-- event_log uses a table-level CHECK; preserve every row while widening the scope vocabulary.
alter table event_log rename to event_log_legacy;
drop index if exists idx_event_log_scope;

create table event_log (
  seq integer primary key autoincrement,
  type text not null,
  scope_kind text not null check (
    scope_kind in ('project', 'character', 'job', 'agent', 'system', 'pet')
  ),
  scope_id text not null,
  payload_json text not null,
  request_id text,
  trace_id text,
  created_at integer not null
);

insert into event_log
  (seq, type, scope_kind, scope_id, payload_json, request_id, trace_id, created_at)
select seq, type, scope_kind, scope_id, payload_json, request_id, trace_id, created_at
from event_log_legacy;

drop table event_log_legacy;
create index idx_event_log_scope on event_log (scope_kind, scope_id, seq);

delete from sqlite_sequence where name in ('event_log', 'event_log_legacy');
insert into sqlite_sequence (name, seq)
select 'event_log', coalesce(max(seq), 0) from event_log;
