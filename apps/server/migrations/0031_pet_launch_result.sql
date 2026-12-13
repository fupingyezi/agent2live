-- A committed launch keeps its original response so retries are byte-for-byte idempotent.
alter table pet_launches add column result_json text check (
  result_json is null or json_valid(result_json)
);
