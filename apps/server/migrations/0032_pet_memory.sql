-- Long-term pet memory. The memory space and persona snapshot come from runtime bindings;
-- this migration only adds item storage and its full-text index.

create table memory_items (
  id text primary key,
  space_id text not null references memory_spaces(id) on delete restrict,
  kind text not null check (kind in ('fact', 'preference', 'event', 'summary')),
  content text not null check (length(content) between 1 and 4000),
  source_kind text not null check (source_kind in ('chat', 'user', 'task')),
  source_ref text,
  content_hash text not null check (length(content_hash) = 64 and content_hash not glob '*[^0-9a-f]*'),
  status text not null check (status in ('pending', 'active', 'superseded', 'deleted')),
  importance integer not null default 3 check (importance between 1 and 5),
  confidence integer check (confidence is null or confidence between 0 and 100),
  supersedes_id text references memory_items(id),
  expires_at integer,
  tombstoned_at integer,
  created_at integer not null,
  updated_at integer not null,
  row_version integer not null default 1 check (row_version >= 1)
);

create index memory_items_space_status_updated
  on memory_items (space_id, status, updated_at desc);

create index memory_items_space_kind
  on memory_items (space_id, kind, updated_at desc);

create index memory_items_space_source
  on memory_items (space_id, source_kind, updated_at desc);

create index memory_items_supersedes on memory_items (supersedes_id);

create index memory_items_dedupe
  on memory_items (source_ref, content_hash)
  where source_ref is not null and status <> 'deleted';

create virtual table memory_fts using fts5(
  content,
  kind,
  source_ref,
  content = 'memory_items',
  content_rowid = 'rowid',
  tokenize = 'unicode61'
);

create trigger memory_fts_insert after insert on memory_items begin
  insert into memory_fts (rowid, content, kind, source_ref)
  values (new.rowid, new.content, new.kind, coalesce(new.source_ref, ''));
end;

create trigger memory_fts_update after update on memory_items begin
  delete from memory_fts where rowid = old.rowid;
  insert into memory_fts (rowid, content, kind, source_ref)
  values (new.rowid, new.content, new.kind, coalesce(new.source_ref, ''));
end;

create trigger memory_fts_delete after delete on memory_items begin
  delete from memory_fts where rowid = old.rowid;
end;
