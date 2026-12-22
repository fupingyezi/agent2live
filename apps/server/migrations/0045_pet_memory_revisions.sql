-- 只保存原条目的版本，删除后不在候选中保留旧正文副本。
alter table memory_items add column supersedes_version integer check (supersedes_version > 0);

drop index memory_items_dedupe;
create index memory_items_dedupe on memory_items(space_id, source_ref, content_hash)
  where source_ref is not null and status <> 'deleted';

-- 外部内容表需按旧值删除索引词，更新后再从内容表读取会留下旧词。
drop trigger memory_fts_update;
drop trigger memory_fts_delete;

create trigger memory_fts_update after update of content, kind, source_ref on memory_items begin
  insert into memory_fts(memory_fts, rowid, content, kind, source_ref)
  values ('delete', old.rowid, old.content, old.kind, coalesce(old.source_ref, ''));
  insert into memory_fts(rowid, content, kind, source_ref)
  values (new.rowid, new.content, new.kind, coalesce(new.source_ref, ''));
end;

create trigger memory_fts_delete after delete on memory_items begin
  insert into memory_fts(memory_fts, rowid, content, kind, source_ref)
  values ('delete', old.rowid, old.content, old.kind, coalesce(old.source_ref, ''));
end;

insert into memory_fts(memory_fts) values ('rebuild');
