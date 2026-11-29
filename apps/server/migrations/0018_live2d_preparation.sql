-- 适用性审计冻结来源素材、目标与输入 hash，并复用一次共享 Agent run 承载模型调用。
-- 时间均为 Unix ms；报告只在检查走完生命周期后写入。
create table live2d_suitability_audits (
  id text primary key,
  live2d_project_version_id text not null references live2d_project_versions(id) on delete restrict,
  agent_run_id text not null unique references agent_runs(id) on delete restrict,
  subject_asset_id text not null references assets(id) on delete restrict,
  input_hash text not null check (length(input_hash) = 64),
  status text not null check (
    status in ('queued','running','preview_ready','failed','stale')
  ),
  overall text not null check (
    overall in ('pass','warning','blocker','incomplete')
  ),
  report_json text,
  created_at integer not null,
  finished_at integer,
  check (
    (status in ('queued','running') and report_json is null and finished_at is null)
    or (status in ('preview_ready','stale') and report_json is not null and finished_at is not null)
    or (status = 'failed' and finished_at is not null)
  )
);
create index ix_live2d_suitability_audits_version on live2d_suitability_audits (live2d_project_version_id, created_at);

-- 用户对单项检查的风险决策不可修改；同一审计、同一种决策对同一检查只记录一次。
create table live2d_audit_decisions (
  id text primary key,
  audit_id text not null references live2d_suitability_audits(id) on delete restrict,
  decision text not null check (decision in ('acknowledge_warnings','accept_risk')),
  check_id text not null check (
    check_id in (
      'canvas.bounds','resolution.min','background.separability','color.separation',
      'subject.count','layout.montage','pose.occlusion','body.range','expression.info',
      'text.presence','props.risk','identity.anchors'
    )
  ),
  reason text not null check (length(reason) between 1 and 1000),
  created_at integer not null,
  unique (audit_id, decision, check_id)
);
create index ix_live2d_audit_decisions_audit on live2d_audit_decisions (audit_id);

-- 审计只能引用绑定到本版本 preparation 文档的 Agent run，创建和推进时都要重新核对。
create trigger trg_live2d_suitability_audits_agent_run_insert
before insert on live2d_suitability_audits
when not exists (
  select 1 from agent_runs
  where id = new.agent_run_id
    and scope_kind = 'live2dDocument'
    and scope_id = (
      select id from live2d_documents
      where live2d_project_version_id = new.live2d_project_version_id and kind = 'preparation'
    )
)
begin select raise(abort, 'LIVE2D_AUDIT_AGENT_RUN_SCOPE_MISMATCH'); end;

create trigger trg_live2d_suitability_audits_agent_run_update
before update on live2d_suitability_audits
when not exists (
  select 1 from agent_runs
  where id = new.agent_run_id
    and scope_kind = 'live2dDocument'
    and scope_id = (
      select id from live2d_documents
      where live2d_project_version_id = new.live2d_project_version_id and kind = 'preparation'
    )
)
begin select raise(abort, 'LIVE2D_AUDIT_AGENT_RUN_SCOPE_MISMATCH'); end;

-- 审计身份与来源 hash 在创建后冻结，避免旧结论挂到新的输入上。
create trigger trg_live2d_suitability_audits_identity_immutable
before update of live2d_project_version_id, agent_run_id, subject_asset_id, input_hash, created_at
on live2d_suitability_audits
begin select raise(abort, 'LIVE2D_AUDIT_IMMUTABLE'); end;

-- 决策是用户意图的历史记录，更新或删除都会让审计结论失去依据。
create trigger trg_live2d_audit_decisions_no_update
before update on live2d_audit_decisions
begin select raise(abort, 'LIVE2D_AUDIT_DECISION_IMMUTABLE'); end;

create trigger trg_live2d_audit_decisions_no_delete
before delete on live2d_audit_decisions
begin select raise(abort, 'LIVE2D_AUDIT_DECISION_IMMUTABLE'); end;
