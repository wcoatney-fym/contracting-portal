-- crm_onboard_failures: let the portal service account write failure rows.
--
-- Problem (2026-12-02 audit): FYM-App's crm-onboard-automation logged every
-- failed onboarding step here with the portal ANON client. This table has RLS
-- on, no policies and no anon/authenticated grants, so every insert was
-- refused, the error was never checked, and the table has been empty since
-- it was created (2026-09-18). 18 FYM roster agents ended up with no GHL user
-- and nobody saw it.
--
-- Fix (with FYM-App crm-onboard-automation writing as the service account):
-- - INSERT for the portal service account only (service@teamfym.com), the
--   same scoping as webhook_log's authenticated_insert_server_logs.
-- - SELECT for that account and portal staff, so failures are reviewable.
-- anon gets nothing.

grant select, insert on public.crm_onboard_failures to authenticated;

drop policy if exists crm_onboard_failures_service_insert on public.crm_onboard_failures;
create policy crm_onboard_failures_service_insert on public.crm_onboard_failures
  for insert to authenticated
  with check (auth.uid() = '2d503fa5-3c3d-437c-9c1b-0caca9c4c05e'::uuid);

drop policy if exists crm_onboard_failures_staff_select on public.crm_onboard_failures;
create policy crm_onboard_failures_staff_select on public.crm_onboard_failures
  for select to authenticated
  using (auth.uid() = '2d503fa5-3c3d-437c-9c1b-0caca9c4c05e'::uuid or public.portal_is_staff());
