-- issue_intake_agent: one agents row per person across intake-link resends.
--
-- Problem (Patricia Wynn, 2026-12-01): AgentIntake.tsx and new-hire-webhook
-- INSERT a fresh agents row on every link issue. Links expire after 72h, so
-- a resend leaves the old row behind (pending/expired, no NPN). The GHL card
-- matcher then sees 2+ agents rows on one email and refuses to link, which
-- stops onboarding with "no resolvable NPN".
--
-- Rule: reuse the newest row for the same email (case-insensitive, trimmed)
-- whose status is pending / expired / in-progress AND that has no submitted
-- agent_intake. Refresh its name/phone/form/agency/expiry, set status back to
-- pending, return its id. Otherwise insert a new row. Completed / terminated
-- rows are never reused (a completed intake is a real record).
--
-- SECURITY INVOKER: callers keep their own RLS rights (staff UI = authenticated,
-- new-hire-webhook = service_role). Advisory lock per email makes concurrent
-- issues for one person serialize instead of both inserting.

create or replace function public.issue_intake_agent(
  p_first_name text,
  p_last_name text,
  p_email text,
  p_phone text,
  p_form_type text,
  p_agency text,
  p_expiration_date timestamptz
) returns uuid
language plpgsql
security invoker
set search_path = public, pg_catalog
as $$
declare
  v_email text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_id uuid;
begin
  if v_email is not null then
    perform pg_advisory_xact_lock(hashtext('issue_intake_agent:' || v_email));

    select a.id into v_id
    from public.agents a
    where lower(btrim(a.email)) = v_email
      and a.status in ('pending', 'expired', 'in-progress')
      and not exists (select 1 from public.agent_intake i where i.agent_id = a.id)
    order by a.created_at desc
    limit 1;
  end if;

  if v_id is not null then
    update public.agents
    set first_name = p_first_name,
        last_name = p_last_name,
        phone = coalesce(p_phone, phone),
        form_type = p_form_type,
        agency = p_agency,
        status = 'pending',
        expiration_date = p_expiration_date
    where id = v_id;
    return v_id;
  end if;

  insert into public.agents (first_name, last_name, email, phone, form_type, agency, status, expiration_date, form_url)
  values (p_first_name, p_last_name, p_email, p_phone, p_form_type, p_agency, 'pending', p_expiration_date,
          'temp-' || gen_random_uuid()::text)
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.issue_intake_agent(text, text, text, text, text, text, timestamptz) from public, anon;
grant execute on function public.issue_intake_agent(text, text, text, text, text, text, timestamptz) to authenticated, service_role;

comment on function public.issue_intake_agent(text, text, text, text, text, text, timestamptz) is
  'Returns the agents.id to issue an intake link for: reuses the newest unfinished (pending/expired/in-progress, no agent_intake) row for the email, else inserts. Prevents duplicate agents rows across resends.';
