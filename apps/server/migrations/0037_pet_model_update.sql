-- Pets bind to a model line; artifacts stay as the currently active snapshot.
pragma defer_foreign_keys = on;

alter table model_builds add column completed_at integer;

update model_builds
set completed_at = coalesce(finished_at, created_at)
where status = 'handoff_ready' and completed_at is null;

alter table pet_launches add column kind text not null default 'activate'
  check (kind in ('activate', 'update'));
alter table pet_launches add column from_artifact_id text
  references model_artifacts(id) on delete restrict;
alter table pet_launches add column to_artifact_id text
  references model_artifacts(id) on delete restrict;

update pet_launches
set to_artifact_id = (
  select pets.active_model_id from pets where pets.id = pet_launches.pet_id
)
where to_artifact_id is null;

alter table pets add column model_type text
  check (model_type is null or model_type in ('live2d', 'import'));
alter table pets add column model_id text;

update pets
set model_type = (
      select case a.source_kind
        when 'model_build' then 'live2d'
        when 'pet_model_import' then 'import'
      end
      from model_artifacts a
      where a.id = pets.active_model_id
    ),
    model_id = (
      select case
          when a.source_kind = 'model_build' then b.live2d_project_version_id
          when a.source_kind = 'pet_model_import' then pi.id
        end
      from model_artifacts a
      left join model_builds b on b.id = a.model_build_id
      left join pet_model_imports pi on pi.artifact_id = a.id
      where a.id = pets.active_model_id
    )
where active_model_id is not null;

drop trigger if exists trg_pets_active_model_binding_insert;
drop trigger if exists trg_pets_active_model_binding_update;
drop trigger if exists trg_runtime_bindings_active_model_update;
drop trigger if exists trg_runtime_bindings_active_model_delete;

create trigger trg_pets_model_insert
before insert on pets
when (new.active_model_id is null) <> (new.model_type is null or new.model_id is null)
  or (
    new.active_model_id is not null
    and not exists (
      select 1 from model_artifacts a
      left join model_builds b on b.id = a.model_build_id
      left join pet_model_imports pi on pi.artifact_id = a.id
      where a.id = new.active_model_id
        and (
          (new.model_type = 'live2d' and b.live2d_project_version_id = new.model_id)
          or (new.model_type = 'import' and pi.id = new.model_id)
        )
    )
  )
begin
  select raise(abort, 'PET_ACTIVE_MODEL_MISMATCH');
end;

create trigger trg_pets_model_update
before update of active_model_id, model_type, model_id on pets
when (new.active_model_id is null) <> (new.model_type is null or new.model_id is null)
  or (
    new.active_model_id is not null
    and not exists (
      select 1 from model_artifacts a
      left join model_builds b on b.id = a.model_build_id
      left join pet_model_imports pi on pi.artifact_id = a.id
      where a.id = new.active_model_id
        and (
          (new.model_type = 'live2d' and b.live2d_project_version_id = new.model_id)
          or (new.model_type = 'import' and pi.id = new.model_id)
        )
    )
  )
begin
  select raise(abort, 'PET_ACTIVE_MODEL_MISMATCH');
end;

alter table runtime_bindings add column model_type text
  check (model_type is null or model_type in ('live2d', 'import'));
alter table runtime_bindings add column model_id text;

update runtime_bindings
set model_type = (
      select case a.source_kind
        when 'model_build' then 'live2d'
        when 'pet_model_import' then 'import'
      end
      from model_artifacts a
      where a.id = runtime_bindings.model_artifact_id
    ),
    model_id = (
      select case
          when a.source_kind = 'model_build' then b.live2d_project_version_id
          when a.source_kind = 'pet_model_import' then pi.id
        end
      from model_artifacts a
      left join model_builds b on b.id = a.model_build_id
      left join pet_model_imports pi on pi.artifact_id = a.id
      where a.id = runtime_bindings.model_artifact_id
    );

create unique index runtime_bindings_pet_model
  on runtime_bindings (pet_id, model_type, model_id);

create trigger trg_runtime_bindings_model_insert
before insert on runtime_bindings
when new.model_type is null
  or new.model_id is null
  or not exists (
    select 1 from pets
    where id = new.pet_id
      and model_type = new.model_type
      and model_id = new.model_id
  )
begin
  select raise(abort, 'PET_MODEL_MISMATCH');
end;

create trigger trg_runtime_bindings_model_update
before update of pet_id, model_type, model_id on runtime_bindings
when new.model_type is null
  or new.model_id is null
  or not exists (
    select 1 from pets
    where id = new.pet_id
      and model_type = new.model_type
      and model_id = new.model_id
  )
begin
  select raise(abort, 'PET_MODEL_MISMATCH');
end;

create trigger trg_pets_model_binding_update
before update of model_type, model_id on pets
when exists (select 1 from runtime_bindings where pet_id = new.id)
 and not exists (
   select 1 from runtime_bindings
   where pet_id = new.id
     and model_type = new.model_type
     and model_id = new.model_id
 )
begin
  select raise(abort, 'PET_MODEL_MISMATCH');
end;

alter table memory_spaces add column model_type text
  check (model_type is null or model_type in ('live2d', 'import'));
alter table memory_spaces add column model_id text;

update memory_spaces
set model_type = (
      select case a.source_kind
        when 'model_build' then 'live2d'
        when 'pet_model_import' then 'import'
      end
      from model_artifacts a
      where a.id = memory_spaces.model_artifact_id
    ),
    model_id = (
      select case
          when a.source_kind = 'model_build' then b.live2d_project_version_id
          when a.source_kind = 'pet_model_import' then pi.id
        end
      from model_artifacts a
      left join model_builds b on b.id = a.model_build_id
      left join pet_model_imports pi on pi.artifact_id = a.id
      where a.id = memory_spaces.model_artifact_id
    );

create unique index memory_spaces_pet_model_namespace
  on memory_spaces (pet_id, model_type, model_id, namespace);

create trigger trg_memory_spaces_model_insert
before insert on memory_spaces
when new.model_type is null
  or new.model_id is null
  or not exists (
    select 1 from pets
    where id = new.pet_id
      and model_type = new.model_type
      and model_id = new.model_id
  )
begin
  select raise(abort, 'PET_MODEL_MISMATCH');
end;

create trigger trg_memory_spaces_model_update
before update of pet_id, model_type, model_id on memory_spaces
when new.model_type is null
  or new.model_id is null
  or not exists (
    select 1 from pets
    where id = new.pet_id
      and model_type = new.model_type
      and model_id = new.model_id
  )
begin
  select raise(abort, 'PET_MODEL_MISMATCH');
end;

drop trigger if exists trg_persona_versions_immutable_update;

alter table persona_versions add column model_type text
  check (model_type is null or model_type in ('live2d', 'import'));
alter table persona_versions add column model_id text;

update persona_versions
set model_type = (
      select case a.source_kind
        when 'model_build' then 'live2d'
        when 'pet_model_import' then 'import'
      end
      from model_artifacts a
      where a.id = persona_versions.model_artifact_id
    ),
    model_id = (
      select case
          when a.source_kind = 'model_build' then b.live2d_project_version_id
          when a.source_kind = 'pet_model_import' then pi.id
        end
      from model_artifacts a
      left join model_builds b on b.id = a.model_build_id
      left join pet_model_imports pi on pi.artifact_id = a.id
      where a.id = persona_versions.model_artifact_id
    );

create index persona_versions_pet_model_identity
  on persona_versions (pet_id, model_type, model_id, created_at desc);

create trigger trg_persona_versions_model_insert
before insert on persona_versions
when new.model_type is null
  or new.model_id is null
  or not exists (
    select 1 from pets
    where id = new.pet_id
      and model_type = new.model_type
      and model_id = new.model_id
  )
begin
  select raise(abort, 'PET_MODEL_MISMATCH');
end;

create trigger trg_persona_versions_immutable_update
before update on persona_versions
begin
  select raise(abort, 'PERSONA_VERSION_IMMUTABLE');
end;
