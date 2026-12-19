-- Skill 审批字段记录触发方式而非来源，与代码命名统一为 approval_trigger。
alter table agent_skills rename column approval_source to approval_trigger;
