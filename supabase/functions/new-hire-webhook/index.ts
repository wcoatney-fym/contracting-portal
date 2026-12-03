import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const FORM_ROUTE_MAP: Record<string, string> = {
  'hip': '/hip',
  'hip-career': '/hip-career',
  'hip-broker': '/hip-broker',
  'life-only': '/life',
  'field': '/field',
  'direct-pay': '/direct-pay',
  'telesales': '/telesales',
};

interface ReferringAgent {
  first_name: string | null;
  last_name: string | null;
  npn: string | null;
}

// Values the Zap's AI step emits when a field is empty — treat as blank.
const BLANKS = new Set(["", "n/a", "na", "none", "null", "undefined", "unknown", "-", "--"]);
const clean = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return BLANKS.has(s.toLowerCase()) ? null : s;
};

/**
 * Referring agent from the new-hire Zap (2026-12-03). Key names are matched
 * loosely — case, spaces, underscores and dashes ignored — so
 * referringAgentFirstName, referring_agent_first_name and
 * "Referring Agent First Name" all land. A nested referring_agent /
 * referringAgent object ({ first_name, last_name, npn }) also works.
 */
const extractReferringAgent = (raw: Record<string, unknown>): ReferringAgent => {
  const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
  const flat = new Map<string, unknown>();
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && !Array.isArray(v) && /^referr/.test(norm(k))) {
      for (const [ik, iv] of Object.entries(v as Record<string, unknown>)) flat.set("referringagent" + norm(ik), iv);
    } else {
      flat.set(norm(k), v);
    }
  }
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = clean(flat.get(k));
      if (v) return v;
    }
    return null;
  };
  const npnRaw = pick("referringagentnpn", "referringnpn", "referrernpn");
  const npnDigits = npnRaw ? npnRaw.replace(/\D/g, "") : "";
  return {
    first_name: pick("referringagentfirstname", "referringfirstname", "referrerfirstname"),
    last_name: pick("referringagentlastname", "referringlastname", "referrerlastname"),
    npn: npnDigits || null,
  };
};

const hasReferral = (r: ReferringAgent) => !!(r.first_name || r.last_name || r.npn);

// ── Referring agent → GHL Contracting contact (2026-12-03) ──────────────────
// The portal writes the referral straight onto the Contracting contact, so it
// never depends on a Zap mapping or a stage change. Only fields that are
// filled are sent — a missing referrer never blanks what is already there.
const GHL_BASE = "https://services.leadconnectorhq.com";
const GHL_VERSION = "2021-07-28";
const REFERRAL_FIELD_KEYS = {
  first_name: "contact.referring_agent_first_name",
  last_name: "contact.referring_agent_last_name",
  npn: "contact.referring_agent_npn",
} as const;

interface ReferralPushResult {
  pushed: boolean;
  contact_id?: string | null;
  matched?: "existing" | "created";
  fields?: string[];
  skipped?: string;
  error?: string;
}

const pushReferralToContracting = async (
  supabase: SupabaseClient,
  person: { firstName: string; lastName: string; email: string; phone: string },
  referrer: ReferringAgent,
): Promise<ReferralPushResult> => {
  if (!hasReferral(referrer)) return { pushed: false, skipped: "no referrer" };
  try {
    // Contracting sub-account credentials (same row push-pipeline-stage uses).
    const { data: cfg } = await supabase
      .from("agent_pipeline_ghl_config")
      .select("ghl_api_key, ghl_location_id")
      .limit(1)
      .maybeSingle();
    if (!cfg?.ghl_api_key || !cfg?.ghl_location_id) return { pushed: false, skipped: "no Contracting GHL config" };
    const headers = {
      Authorization: `Bearer ${cfg.ghl_api_key}`,
      Version: GHL_VERSION,
      "Content-Type": "application/json",
    };

    // Field keys → ids in this location.
    const cfRes = await fetch(`${GHL_BASE}/locations/${cfg.ghl_location_id}/customFields?model=contact`, { headers });
    if (!cfRes.ok) return { pushed: false, error: `customFields lookup ${cfRes.status}` };
    const idByKey = new Map<string, string>();
    for (const f of ((await cfRes.json()).customFields || []) as { id?: string; fieldKey?: string }[]) {
      if (f.id && f.fieldKey) idByKey.set(f.fieldKey, f.id);
    }
    const customFields: { id: string; value: string }[] = [];
    const fields: string[] = [];
    for (const [k, key] of Object.entries(REFERRAL_FIELD_KEYS)) {
      const value = referrer[k as keyof ReferringAgent];
      if (!value) continue;
      const id = idByKey.get(key);
      if (!id) return { pushed: false, error: `field ${key} not found in Contracting` };
      customFields.push({ id, value });
      fields.push(key);
    }

    // Existing contact (by email, then phone) → update ONLY the referral fields.
    let contactId: string | null = null;
    for (const [param, val] of [["email", person.email], ["number", person.phone]] as const) {
      if (!val || contactId) continue;
      const dupRes = await fetch(
        `${GHL_BASE}/contacts/search/duplicate?locationId=${cfg.ghl_location_id}&${param}=${encodeURIComponent(val)}`,
        { headers },
      );
      if (dupRes.ok) contactId = (await dupRes.json())?.contact?.id ?? null;
    }

    if (contactId) {
      const res = await fetch(`${GHL_BASE}/contacts/${contactId}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ customFields }),
      });
      if (!res.ok) return { pushed: false, contact_id: contactId, error: `contact update ${res.status}: ${(await res.text()).slice(0, 200)}` };
      return { pushed: true, contact_id: contactId, matched: "existing", fields };
    }

    // No Contracting contact yet → create it with the referral on it. The
    // Contracting Zap that runs right after matches this contact by email/phone
    // and updates it, so no duplicate.
    const res = await fetch(`${GHL_BASE}/contacts/upsert`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        locationId: cfg.ghl_location_id,
        firstName: person.firstName,
        lastName: person.lastName,
        email: person.email || undefined,
        phone: person.phone || undefined,
        customFields,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { pushed: false, error: `contact upsert ${res.status}: ${JSON.stringify(body).slice(0, 200)}` };
    return { pushed: true, contact_id: body?.contact?.id ?? null, matched: "created", fields };
  } catch (e) {
    return { pushed: false, error: e instanceof Error ? e.message : String(e) };
  }
};

const generateSecurityCode = (): string => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

interface AutoSendParams {
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  formType: string;
  agency: string;
  referringAgent: ReferringAgent;
  baseUrl: string;
  supabase: SupabaseClient;
  supabaseUrl: string;
  supabaseAnonKey: string;
}

const autoSendForm = async (params: AutoSendParams) => {
  const {
    firstName, lastName, email, phoneNumber,
    formType, agency, referringAgent, baseUrl, supabase,
    supabaseUrl, supabaseAnonKey,
  } = params;

  const securityCode = generateSecurityCode();
  const expirationDate = new Date();
  expirationDate.setHours(expirationDate.getHours() + 72);

  // Reuses the person's unfinished agents row on resend (one row per person —
  // duplicate rows break the GHL card → agent NPN link). See migration
  // 20261201170000_issue_intake_agent.sql.
  const { data: agentId, error: agentError } = await supabase.rpc("issue_intake_agent", {
    p_first_name: firstName,
    p_last_name: lastName,
    p_email: email,
    p_phone: phoneNumber,
    p_form_type: formType,
    p_agency: agency,
    p_expiration_date: expirationDate.toISOString(),
  });

  if (agentError) throw agentError;
  const agent = { id: agentId as string };

  // Write security code to barrier table (anon-unreadable). Upsert: a reused
  // row already has a code from the earlier link — replace it.
  const { error: codeError } = await supabase
    .from("agent_security_codes")
    .upsert({ agent_id: agent.id, security_code: securityCode }, { onConflict: "agent_id" });
  if (codeError) throw codeError;

  const formUrl = `${baseUrl}${FORM_ROUTE_MAP[formType]}?id=${agent.id}`;

  // Referrer: written only when this push carries one, so a re-push without
  // referral fields never wipes a referrer already on file. The row's stored
  // referrer is what goes to the Contracting Zap either way.
  const agentUpdate: Record<string, string> = { form_url: formUrl };
  if (hasReferral(referringAgent)) {
    if (referringAgent.first_name) agentUpdate.referring_agent_first_name = referringAgent.first_name;
    if (referringAgent.last_name) agentUpdate.referring_agent_last_name = referringAgent.last_name;
    if (referringAgent.npn) agentUpdate.referring_agent_npn = referringAgent.npn;
  }
  const { data: stored, error: updateError } = await supabase
    .from("agents")
    .update(agentUpdate)
    .eq("id", agent.id)
    .select("referring_agent_first_name, referring_agent_last_name, referring_agent_npn")
    .single();
  if (updateError) throw updateError;
  const referrer: ReferringAgent = {
    first_name: stored?.referring_agent_first_name ?? null,
    last_name: stored?.referring_agent_last_name ?? null,
    npn: stored?.referring_agent_npn ?? null,
  };

  await supabase.from("activity_log").insert({
    agent_id: agent.id,
    action: "form_created",
    details: `Auto-generated form for new hire ${firstName} ${lastName}`,
  });

  // Referral onto the Contracting contact BEFORE the Contracting Zap runs, so
  // the contact exists (with the referral) when the Zap looks it up. Best
  // effort: a GHL problem is logged, never blocks the intake link.
  const referralPush = await pushReferralToContracting(
    supabase, { firstName, lastName, email, phone: phoneNumber }, referrer,
  );
  if (!referralPush.skipped) {
    await supabase.from("webhook_log").insert({
      function_name: "new-hire-webhook:referral-ghl",
      payload: { agent_id: agent.id, email, referrer, ...referralPush },
      outcome: referralPush.pushed ? "pushed" : "failed",
      error_message: referralPush.error ?? null,
    });
  }

  const populateWebhookUrl = `${supabaseUrl}/functions/v1/populate-form-webhook`;

  const webhookPayload = {
    firstName,
    lastName,
    email,
    phone: phoneNumber,
    formType,
    agency,
    // Links the Contracting contact to this agents row (contact.fym_portal_agent_id).
    portalAgentId: agent.id,
    referringAgent: referrer,
    generatedUrl: formUrl,
    securityCode,
    expirationDate: expirationDate.toISOString(),
  };

  console.log(`[autoSendForm] Triggering populate webhook for ${firstName} ${lastName} (${formType}/${agency})`);

  const populateResponse = await fetch(populateWebhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${supabaseAnonKey}`,
    },
    body: JSON.stringify(webhookPayload),
  });

  if (!populateResponse.ok) {
    const errorText = await populateResponse.text();
    console.error(`[autoSendForm] Populate webhook failed (${populateResponse.status}):`, errorText);
    throw new Error(`Populate webhook failed with status ${populateResponse.status}: ${errorText}`);
  }

  const populateResult = await populateResponse.json();

  if (!populateResult.success) {
    console.error(`[autoSendForm] Zapier forwarding failed:`, populateResult);
    throw new Error(`Zapier forwarding reported failure: ${JSON.stringify(populateResult)}`);
  }

  console.log(`[autoSendForm] Successfully triggered Zapier for ${firstName} ${lastName} — agent ${agent.id}`);

  return { agentId: agent.id, formUrl, referringAgent: referrer, referralPush };
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  try {
    if (req.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Method not allowed" }),
        {
          status: 405,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const raw = await req.json();

    const firstName = raw.firstName || raw.first_name || '';
    const lastName = raw.lastName || raw.last_name || '';
    const email = raw.email || '';
    const phoneNumber = raw.phoneNumber || raw.phone_number || '';
    const formType = (raw.formType || raw.form_type || '').toLowerCase().trim().replace(/\s+/g, '-');
    const agency = raw.agency || 'FYM';
    const appUrl = raw.appUrl || raw.app_url || '';
    const referringAgent = extractReferringAgent(raw);

    if (!firstName || !lastName || !email || !phoneNumber) {
      return new Response(
        JSON.stringify({
          error: "Missing required fields",
          required: ["firstName (or first_name)", "lastName (or last_name)", "email", "phoneNumber (or phone_number)"],
          received: { firstName, lastName, email, phoneNumber },
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") || '';

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error("Missing Supabase configuration");
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    await supabase.from("webhook_log").insert({
      function_name: "new-hire-webhook",
      // received_keys: what the Zap actually sent, so a mis-named field shows here.
      payload: { firstName, lastName, email, phoneNumber, formType, agency, referringAgent, received_keys: Object.keys(raw) },
      outcome: "received",
    });

    // CP site retirement (2026-11-04): form pages live on the FYM App now.
    const baseUrl = (appUrl || "https://agency.teamfym.com").replace(/\/+$/, '');

    const directAutoSend = !!(formType && FORM_ROUTE_MAP[formType]);

    if (directAutoSend) {
      const result = await autoSendForm({
        firstName, lastName, email, phoneNumber,
        formType, agency, referringAgent, baseUrl, supabase,
        supabaseUrl, supabaseAnonKey,
      });

      return new Response(
        JSON.stringify({
          success: true,
          message: "New hire processed and form sent automatically",
          agent_id: result.agentId,
          form_url: result.formUrl,
          referring_agent: result.referringAgent,
          referral_ghl: result.referralPush,
          auto_sent: true,
        }),
        {
          status: 201,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const { data, error } = await supabase
      .from("new_hires")
      .insert({
        first_name: firstName,
        last_name: lastName,
        email: email,
        phone_number: phoneNumber,
        form_type: formType || undefined,
        agency: agency,
        processed: false,
      })
      .select()
      .single();

    if (error) {
      if (error.code === "23505") {
        return new Response(
          JSON.stringify({
            error: "Duplicate entry",
            message: "An agent with this email already exists in new hires",
          }),
          {
            status: 409,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }
      throw error;
    }

    const dbFormType = data.form_type;

    if (dbFormType && FORM_ROUTE_MAP[dbFormType]) {
      const result = await autoSendForm({
        firstName, lastName, email, phoneNumber,
        formType: dbFormType, agency, referringAgent, baseUrl, supabase,
        supabaseUrl, supabaseAnonKey,
      });

      await supabase
        .from("new_hires")
        .update({ processed: true })
        .eq("id", data.id);

      return new Response(
        JSON.stringify({
          success: true,
          message: "New hire added and form sent automatically based on database form type",
          new_hire_id: data.id,
          agent_id: result.agentId,
          form_url: result.formUrl,
          referring_agent: result.referringAgent,
          referral_ghl: result.referralPush,
          auto_sent: true,
          form_type_source: "database_default",
        }),
        {
          status: 201,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: "New hire added successfully",
        data,
        auto_sent: false,
      }),
      {
        status: 201,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Error processing new hire webhook:", error);

    return new Response(
      JSON.stringify({
        error: "Internal server error",
        message: error instanceof Error ? error.message : "Unknown error",
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});
