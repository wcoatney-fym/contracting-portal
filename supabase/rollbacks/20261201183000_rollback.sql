-- Paste-ready rollback for 20261201183000_revoke_hub_tokens_on_dnf_terminated.sql
-- Drops the triggers and functions. Does NOT re-activate tokens revoked by the
-- backfill (those agents are DNF/Terminated); re-activate by hand if needed.
drop trigger if exists trg_agent_hub_tokens_guard_exited on public.agent_hub_tokens;
drop trigger if exists trg_agent_pipeline_revoke_hub_tokens on public.agent_pipeline;
drop function if exists public.guard_hub_token_for_exited_agent();
drop function if exists public.revoke_hub_tokens_on_pipeline_exit();
drop function if exists public.agent_has_exited_pipeline(uuid);
