-- 事件链切换为 agent-chunk/2 后不再兼容旧格式：清除非 v2 事件及依赖它们的旧运行日志。
-- 被领域表引用的旧运行保留行以维持外键约束，但不再保留事件与派生日志。
delete from agent_events where schema_version <> 'agent-chunk/2';

delete from agent_approvals
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_messages
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_run_inputs
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_sandbox_runs
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_session_images
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_skill_bindings
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_tool_invocations
where run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_session_memory
where through_run_id in (
  select r.id from agent_runs r
  where not exists (select 1 from agent_events e where e.run_id = r.id)
);

delete from agent_runs
where not exists (select 1 from agent_events e where e.run_id = agent_runs.id)
  and id not in (select agent_run_id from generation_jobs)
  and id not in (select agent_run_id from live2d_edit_runs)
  and id not in (select agent_run_id from live2d_suitability_audits)
  and id not in (select agent_run_id from prompt_reverse_results)
  and id not in (select agent_run_id from prompt_suggestions)
  and id not in (select agent_run_id from prompt_sync_results);

delete from agent_sessions
where not exists (select 1 from agent_runs r where r.session_id = agent_sessions.id);
