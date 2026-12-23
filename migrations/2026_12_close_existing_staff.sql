-- Accounts closed before the "closed" status existed were stored as 'inactive'.
-- Mark the ones you closed so they disappear from admin lists and counts.
-- Replace the codes below with the SA / GHA codes you closed, then run.
update service_agents set status = 'closed' where sa_code in ('SA0000');
update gha_agents     set status = 'closed' where gha_code in ('GHA0000');
