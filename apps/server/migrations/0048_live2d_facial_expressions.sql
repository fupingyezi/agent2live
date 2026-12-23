-- 脸部表情运行按动作逐项记录结论、失败阶段、候选关联与依赖指纹。
-- 运行与文档身份创建后不可变；同一运行内一个动作键只保留一条结果。
create table live2d_facial_expression_results (
  id text primary key,
  agent_run_id text not null references agent_runs(id) on delete restrict,
  document_id text not null references live2d_documents(id) on delete restrict,
  action_key text not null check (length(action_key) between 1 and 64),
  label text not null check (length(label) between 1 and 80),
  scope text not null check (length(scope) between 1 and 32),
  required integer not null check (required in (0,1)),
  item_order integer not null check (item_order >= 0),
  plan_version text not null check (length(plan_version) between 1 and 64),
  source text not null check (length(source) between 1 and 32),
  status text not null check (
    status in ('pending','running','present','reused','needs_confirmation','needs_repair','unauthorized','failed','skipped')
  ),
  stage text not null check (
    stage in ('planning','material','generation','validation','preview','write','completed')
  ),
  reason text check (reason is null or length(reason) between 1 and 500),
  retryable integer not null default 0 check (retryable in (0,1)),
  candidate_id text references live2d_edit_runs(id) on delete restrict,
  material_source text not null default 'none' check (
    material_source in ('none','reference','generated','reused','base')
  ),
  evidence_json text not null default '{}',
  dependency_fingerprint text not null check (length(dependency_fingerprint) = 64),
  created_at integer not null,
  updated_at integer not null,
  unique (agent_run_id, action_key)
);
create index ix_live2d_facial_results_document on live2d_facial_expression_results (document_id, created_at);

create trigger trg_live2d_facial_results_run_scope
before insert on live2d_facial_expression_results
when not exists (
  select 1 from agent_runs
  where id = new.agent_run_id and scope_kind = 'live2dDocument' and scope_id = new.document_id
)
begin select raise(abort, 'LIVE2D_FACIAL_RUN_SCOPE_MISMATCH'); end;

create trigger trg_live2d_facial_results_identity_immutable
before update of agent_run_id, document_id, action_key on live2d_facial_expression_results
begin select raise(abort, 'LIVE2D_FACIAL_RESULT_IMMUTABLE'); end;

-- 用户确认或修正的部件分组按文档保存；基础图层指纹变化后旧确认自动失效。
create table live2d_facial_part_groups (
  document_id text primary key references live2d_documents(id) on delete restrict,
  groups_json text not null,
  protected_ids_json text,
  unresolved_ids_json text,
  base_fingerprint text not null check (length(base_fingerprint) = 64),
  row_version integer not null check (row_version >= 1),
  created_at integer not null,
  updated_at integer not null
);
