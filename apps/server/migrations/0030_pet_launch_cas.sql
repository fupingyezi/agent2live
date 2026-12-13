-- Launch commits compare the active pet snapshot captured when the renderer begins loading.
alter table pet_launches add column expected_enabled_pet_id text references pets(id) on delete set null;
alter table pet_launches add column expected_enabled_row_version integer;
