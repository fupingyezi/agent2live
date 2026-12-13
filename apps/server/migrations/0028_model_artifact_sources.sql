-- Artifact can be produced by a Live2D build or a validated standalone Pet model import.
-- Foreign-key checks are deferred because existing Pet tables reference model_artifacts.
pragma defer_foreign_keys = on;

create table model_artifacts_new (
  id text primary key,
  source_kind text not null check (source_kind in ('model_build', 'pet_model_import')),
  source_id text not null check (length(trim(source_id)) between 1 and 128),
  model_build_id text unique references model_builds(id) on delete restrict,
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
  ),
  check (
    (
      source_kind = 'model_build'
      and model_build_id is not null
      and source_id = model_build_id
    )
    or
    (
      source_kind = 'pet_model_import'
      and model_build_id is null
    )
  )
);

insert into model_artifacts_new
  (id, source_kind, source_id, model_build_id, bundle_id, entry, content_digest,
   moc_version, cubism_core_version, runtime_version, capabilities_json,
   handed_off_at, handoff_target)
select id, 'model_build', model_build_id, model_build_id, bundle_id, entry, content_digest,
       moc_version, cubism_core_version, runtime_version, capabilities_json,
       handed_off_at, handoff_target
from model_artifacts;

drop table model_artifacts;
alter table model_artifacts_new rename to model_artifacts;

create index ix_model_artifacts_bundle on model_artifacts (bundle_id);
create unique index ix_model_artifacts_source on model_artifacts (source_kind, source_id);

-- A standalone Pet import becomes previewable only after its validated import record exists.
create table pet_model_imports (
  id text primary key,
  artifact_id text not null unique references model_artifacts(id) on delete restrict,
  status text not null check (status in ('pending', 'validated')),
  created_at integer not null
);
