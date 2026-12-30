-- Preserve existing project IDs and their builds on upgrade.
create trigger trg_live2d_projects_single_owner
before insert on live2d_projects
when exists (select 1 from live2d_projects where art_project_id = new.art_project_id)
begin
  select raise(abort, 'art project already has a Live2D project');
end;
