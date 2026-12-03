-- Referring agent on the portal agents row (2026-12-03).
--
-- Problem: referral new hires lost their referring agent between the GHL
-- stage-change Zap and the Contracting subaccount. new-hire-webhook read only
-- name/email/phone/form/agency, agents had nowhere to store a referrer, and
-- populate-form-webhook never forwarded one to the Contracting Zap.
--
-- These columns travel with the agents row through the FYM App migration.
-- Written by new-hire-webhook only when the inbound payload carries them; a
-- blank re-push never wipes a referrer already on file.

alter table public.agents
  add column if not exists referring_agent_first_name text,
  add column if not exists referring_agent_last_name text,
  add column if not exists referring_agent_npn text;

comment on column public.agents.referring_agent_first_name is 'Referring agent first name, from the new-hire Zap (new-hire-webhook).';
comment on column public.agents.referring_agent_last_name is 'Referring agent last name, from the new-hire Zap (new-hire-webhook).';
comment on column public.agents.referring_agent_npn is 'Referring agent NPN (digits only), from the new-hire Zap (new-hire-webhook).';
