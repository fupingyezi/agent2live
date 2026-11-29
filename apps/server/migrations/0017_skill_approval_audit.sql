alter table agent_skills add column approved_at integer;
alter table agent_skills add column approval_source text
  check (approval_source in ('manual','auto_activation'));
