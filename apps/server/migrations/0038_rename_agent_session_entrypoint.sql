-- 会话归属字段与代码/DTO 统一为 entrypoint；索引与部分索引谓词随列重命名自动更新。
alter table agent_sessions rename column surface to entrypoint;
