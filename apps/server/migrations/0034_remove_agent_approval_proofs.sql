drop index if exists agent_approval_proofs_approval;
drop table if exists agent_approval_proofs;
alter table agent_approvals drop column requires_proof;
alter table agent_approvals drop column state_hash;
alter table agent_approvals drop column content_hash;
