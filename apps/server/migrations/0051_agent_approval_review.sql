-- Only the review presentation category is persistent; the actual preview stays in memory.
ALTER TABLE agent_approvals ADD COLUMN review_kind TEXT
  CHECK (review_kind IN ('network', 'script', 'command', 'generic'));

-- Pending requests created before this migration must not gain an inline approval path.
UPDATE agent_approvals SET review_kind = CASE
  WHEN tool_id = 'bash.exec' THEN 'command'
  WHEN tool_id LIKE 'sandbox.%' THEN 'script'
  WHEN tool_id LIKE 'web.%' THEN 'network'
  ELSE 'generic'
END
WHERE tool_id = 'bash.exec' OR tool_id LIKE 'sandbox.%' OR tool_id LIKE 'web.%'
  OR tool_id LIKE 'files.%' OR tool_id LIKE 'task.%' OR tool_id LIKE 'memory.%';
