drop index if exists agent_child_results_workflow;
drop table if exists agent_child_results;

alter table agent_events add column surface_op text;
alter table agent_events add column source_event_seqs text;
alter table agent_events add column message_id text;
alter table agent_events add column source_json text;
