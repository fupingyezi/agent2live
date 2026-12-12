alter table agent_skills add column lifecycle text not null default 'active'
  check (lifecycle in ('active', 'deleted'));
alter table external_agents add column control_channels_json text not null default '[]';
