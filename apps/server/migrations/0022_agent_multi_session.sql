alter table agent_sessions add column title text not null default '新会话';
alter table agent_sessions add column title_source text not null default 'auto';
alter table agent_sessions add column archived_at integer;
alter table agent_sessions add column creation_key text;

drop index if exists agent_sessions_scope;

create index agent_sessions_stage_history
  on agent_sessions (surface, scope_kind, scope_id, archived_at, updated_at desc);

create unique index agent_sessions_creation_key
  on agent_sessions (creation_key)
  where creation_key is not null;

create unique index agent_sessions_implicit_scope
  on agent_sessions (surface, scope_kind, scope_id)
  where creation_key is null
    and surface is not null
    and scope_kind is not null
    and scope_id is not null;
