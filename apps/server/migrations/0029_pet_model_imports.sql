-- Standalone Pet imports keep the user-facing display name and normalized manifest for later Pet creation.
alter table pet_model_imports add column display_name text not null default 'Imported model';
alter table pet_model_imports add column manifest_json text not null default '{}'
  check (json_valid(manifest_json));
alter table pet_model_imports add column updated_at integer not null default 0;
