-- Revoke Agent Hub access when an agent goes DNF / Terminated.
--
-- Rule (Will, 2026-12-01): when an agent's contracting pipeline card goes to
-- DNF or Terminated, their FYM App access is revoked: app login (FYM-App
-- agent-lifecycle-sync) AND Agent Hub link (this migration).
--
-- Starting case: Alisha Barnes moved to DNF 2026-12-01 15:06 UTC; her Hub
-- token stayed active, and HubLogin.tsx would mint a fresh one from name + NPN
-- even if it were revoked.
--
-- 1. agent_has_exited_pipeline(agent_id): true when the agent has at least one
--    pipeline card and EVERY card is dnf/terminated. An agent with any other
--    live card keeps their Hub.
-- 2. AFTER insert / update of stage, agent_id on agent_pipeline: when the card
--    lands in dnf/terminated and the agent has exited, deactivate their tokens.
-- 3. BEFORE insert / update on agent_hub_tokens: refuse an ACTIVE token for an
--    exited agent (P0001). Covers HubLogin.tsx, hubToken.ts, contracting-form
--    and any service-role path. Reactivated agents (card leaves dnf/terminated)
--    can get a new token again.
-- 4. Backfill: revoke live tokens of agents who have already exited.

create or replace function public.agent_has_exited_pipeline(p_agent_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select exists (select 1 from public.agent_pipeline p where p.agent_id = p_agent_id)
     and not exists (
       select 1 from public.agent_pipeline p
       where p.agent_id = p_agent_id
         and lower(coalesce(p.stage, '')) not in ('dnf', 'terminated')
     );
$$;

revoke all on function public.agent_has_exited_pipeline(uuid) from public, anon;
grant execute on function public.agent_has_exited_pipeline(uuid) to authenticated, service_role;

-- 2. Card moves to dnf/terminated -> revoke Hub tokens.
create or replace function public.revoke_hub_tokens_on_pipeline_exit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  if new.agent_id is not null
     and lower(coalesce(new.stage, '')) in ('dnf', 'terminated')
     and public.agent_has_exited_pipeline(new.agent_id) then
    update public.agent_hub_tokens
       set is_active = false,
           revoked_at = coalesce(revoked_at, now())
     where agent_id = new.agent_id
       and is_active;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_agent_pipeline_revoke_hub_tokens on public.agent_pipeline;
create trigger trg_agent_pipeline_revoke_hub_tokens
  after insert or update of stage, agent_id on public.agent_pipeline
  for each row execute function public.revoke_hub_tokens_on_pipeline_exit();

-- 3. Never (re)issue an active token to an exited agent.
create or replace function public.guard_hub_token_for_exited_agent()
returns trigger
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
begin
  if new.is_active and public.agent_has_exited_pipeline(new.agent_id) then
    raise exception 'Agent Hub access revoked: agent % is DNF/Terminated', new.agent_id
      using errcode = 'P0001',
            hint = 'Move the pipeline card out of DNF/Terminated (Reactivated) to restore Hub access.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_agent_hub_tokens_guard_exited on public.agent_hub_tokens;
create trigger trg_agent_hub_tokens_guard_exited
  before insert or update of is_active, agent_id on public.agent_hub_tokens
  for each row execute function public.guard_hub_token_for_exited_agent();

-- 4. Backfill.
update public.agent_hub_tokens t
   set is_active = false,
       revoked_at = coalesce(t.revoked_at, now())
 where t.is_active
   and public.agent_has_exited_pipeline(t.agent_id);
