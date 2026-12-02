-- Dead agencies stop syncing from GHL (Will, 2026-12-02).
--
-- The CRM ops Agencies tab "Active" toggle (hierarchy_agencies.is_active) is
-- the single switch for a dead client. cron_trigger_ghl_sync queued every
-- connected agency_ghl_configs row regardless of it, so Aspire (already
-- switched off) kept syncing, and Wisechoice (dead) kept a contact sync
-- running that never finishes. Now only active agencies are queued; the
-- function is otherwise unchanged.
--
-- Also switches Wisechoice off (Will: "wisechoice is dead"). Nothing is
-- deleted: its GHL config, users, contacts and roster stay; switching it back
-- on in CRM ops restores the sync. Companion FYM-App change holds CRM pushes,
-- GHL user creation and Onboard to CRM for inactive agencies.

CREATE OR REPLACE FUNCTION public.cron_trigger_ghl_sync(target_hour integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
eastern_hour int;
BEGIN
eastern_hour := EXTRACT(HOUR FROM now() AT TIME ZONE 'America/New_York');

IF eastern_hour != target_hour THEN
RETURN;
END IF;

-- Safety valve: reset any agencies stuck in sync_in_progress for > 30 minutes
UPDATE agency_ghl_configs
SET sync_in_progress = false,
sync_cursor = null,
sync_fetched_so_far = 0,
sync_total_expected = 0
WHERE sync_in_progress = true
AND updated_at < now() - interval '30 minutes';

DELETE FROM ghl_sync_queue;

INSERT INTO ghl_sync_queue (agency_id)
SELECT c.agency_id
FROM agency_ghl_configs c
JOIN hierarchy_agencies ha ON ha.id = c.agency_id
WHERE c.connection_status = 'connected'
AND c.ghl_api_key IS NOT NULL
AND c.ghl_location_id IS NOT NULL
AND ha.is_active = true
ORDER BY c.agency_id;

PERFORM cron_sync_next_ghl_agency();
END;
$function$;

UPDATE public.hierarchy_agencies
SET is_active = false, updated_at = now()
WHERE id = 'bab43e2b-c11b-4cd2-9e86-83c0ec9298c4' AND name = 'Wisechoice' AND is_active;
