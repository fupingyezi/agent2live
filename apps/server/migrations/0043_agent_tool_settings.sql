create table agent_tool_settings (
  assistant text not null,
  feature text not null,
  enabled integer not null check (enabled in (0,1)),
  version integer not null,
  primary key (assistant,feature)
);
