create table if not exists permission_policies (
  capability text primary key check (
    capability in ('files', 'commands', 'network', 'external_apps', 'pet', 'diagnostics')
  ),
  decision text not null check (decision in ('allow', 'ask', 'deny')),
  options_json text not null default '{}',
  row_version integer not null default 1 check (row_version >= 1),
  updated_at integer not null
);

insert into permission_policies (capability, decision, options_json, row_version, updated_at)
values
  ('commands', 'ask', '{}', 1, cast(strftime('%s', 'now') as integer) * 1000),
  ('diagnostics', 'ask', '{}', 1, cast(strftime('%s', 'now') as integer) * 1000),
  ('external_apps', 'deny', '{}', 1, cast(strftime('%s', 'now') as integer) * 1000),
  ('files', 'ask', '{"scope":"selected"}', 1, cast(strftime('%s', 'now') as integer) * 1000),
  ('network', 'deny', '{}', 1, cast(strftime('%s', 'now') as integer) * 1000),
  ('pet', 'allow', '{}', 1, cast(strftime('%s', 'now') as integer) * 1000);
