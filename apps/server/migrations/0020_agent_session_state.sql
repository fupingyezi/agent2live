-- Session 以 scope 复用同一段聊天上下文；旧单次运行数据不参与新状态模型。
alter table agent_sessions add column surface text;
alter table agent_sessions add column scope_kind text;
alter table agent_sessions add column scope_id text;
alter table agent_sessions add column state_json text not null
  default '{"draft":"","model":null,"scrollTop":0}';
alter table agent_sessions add column row_version integer not null default 1;
alter table agent_sessions add column updated_at integer not null default 0;

create unique index agent_sessions_scope
  on agent_sessions (surface, scope_kind, scope_id)
  where surface is not null
    and scope_kind is not null
    and scope_id is not null;
