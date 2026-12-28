import { createClient } from "npm:@supabase/supabase-js@2";

const PLATFORM_URL = Deno.env.get("SUPABASE_URL") ?? "https://idsvtzsravxgxpotkfzc.supabase.co";
const PLATFORM_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? "";
const PLATFORM_SECRET = Deno.env.get("PLATFORM_SUPABASE_SECRET_KEY") ?? "";
const SESSIONS_URL = Deno.env.get("SESSIONS_SUPABASE_URL") ?? "https://ssrzmdtdrmevydfioxba.supabase.co";
const SESSIONS_SECRET = Deno.env.get("SESSIONS_SUPABASE_SERVICE_ROLE_KEY") ?? "";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
};
function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
function fail(message: string, status = 400, code?: string) {
  return response({ error: message, ...(code ? { code } : {}) }, status);
}
async function rest(base: string, key: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("apikey", key); headers.set("Authorization", "Bearer " + key); headers.set("Content-Type", "application/json");
  const res = await fetch(base + "/rest/v1/" + path, { ...init, headers });
  const raw = await res.text();
  let data: any = null; try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!res.ok) { const e = new Error(data?.message || data?.error || raw || "Database request failed"); (e as any).status = res.status; throw e; }
  return data;
}
async function authenticateUser(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\\s+/i, "").trim();
  if (!token || !PLATFORM_ANON_KEY) return null;
  const res = await fetch(PLATFORM_URL + "/auth/v1/user", { headers: { apikey: PLATFORM_ANON_KEY, Authorization: "Bearer " + token } });
  if (!res.ok) return null;
  const user = await res.json(); return typeof user?.id === "string" ? user.id : null;
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function authenticateHelper(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\\s+/i, "").trim();
  if (!token || token.length < 40 || token.length > 100 || !SESSIONS_SECRET) return null;
  const hash = await sha256(token);
  const rows = await rest(SESSIONS_URL, SESSIONS_SECRET, "instagram_local_pairings?select=id,user_id,status&helper_token_hash=eq." + encodeURIComponent(hash) + "&status=eq.completed&limit=1");
  const pairing = rows?.[0]; if (!pairing?.user_id) return null;
  await rest(SESSIONS_URL, SESSIONS_SECRET, "instagram_local_pairings?id=eq." + encodeURIComponent(pairing.id) + "&status=eq.completed", {
    method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ helper_last_seen_at: new Date().toISOString() }),
  }).catch(() => null);
  return { userId: pairing.user_id, pairingId: pairing.id };
}
function qs(params: Record<string, string>) { return new URLSearchParams(params).toString(); }

async function taskForUser(jobId: string, userId: string) {
  const jobs = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_jobs?" + qs({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    id: "eq." + jobId, user_id: "eq." + userId, limit: "1",
  }));
  const job = jobs?.[0]; if (!job || !["pub_run", "pub_run_fast"].includes(job.job_type)) return null;
  const items = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items?" + qs({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,status,attempt_count,max_attempts,available_at,locked_at,locked_by,error_message,created_at,processed_at",
    job_id: "eq." + jobId, user_id: "eq." + userId, order: "created_at.asc",
  }));
  const ids = (items || []).map((i: any) => i.id);
  const results = ids.length ? await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_results?" + qs({
    select: "id,job_item_id,user_id,content_type,source_url,canonical_url,platform_content_id,username,published_at,metrics,extracted_data,scraped_at",
    job_item_id: "in.(" + ids.join(",") + ")", user_id: "eq." + userId,
  })) : [];
  const byId = new Map((results || []).map((r: any) => [r.job_item_id, r]));
  return { ...job, items: (items || []).map((i: any) => ({ ...i, result: byId.get(i.id) || null })) };
}
async function getHelperItem(itemId: string, userId: string) {
  const rows = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items?" + qs({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,status,locked_at,locked_by",
    id: "eq." + itemId, user_id: "eq." + userId, item_type: "eq.published_date_fast", limit: "1",
  }));
  return rows?.[0] || null;
}
async function helperClaim(body: any, userId: string) {
  const workerId = typeof body.workerId === "string" ? body.workerId.trim() : "";
  const limit = Number.isInteger(body.limit) ? body.limit : 5;
  const resumeIds = Array.isArray(body.resumeItemIds) ? body.resumeItemIds : [];
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(workerId) || limit < 1 || limit > 5 || resumeIds.length > 5 || resumeIds.some((x: unknown) => typeof x !== "string"))
    throw Object.assign(new Error("A valid worker ID, resume list, and batch size from 1 to 5 are required."), { status: 400 });
  const resumedItemIds: string[] = [], items: any[] = [];
  for (const id of resumeIds) {
    const ok = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_fast_claim_resume", {
      method: "POST", body: JSON.stringify({ p_user_id: userId, p_item_id: id, p_worker_id: workerId }),
    });
    if (ok === true) resumedItemIds.push(id);
  }
  for (const id of resumedItemIds) {
    const item = await getHelperItem(id, userId); if (!item) continue;
    const job = await taskForUser(item.job_id, userId);
    const meta = job?.request_metadata?.item_metadata?.[item.normalized_url];
    if (meta?.username && meta?.shortcode) items.push({
      itemId: item.id, jobId: item.job_id, reelUrl: item.normalized_url, username: meta.username,
      shortcode: meta.shortcode, analysisId: meta.analysisId || null,
      analysisTargets: Array.isArray(meta.analysisTargets) ? meta.analysisTargets : null,
    });
  }
  while (items.length < limit) {
    const claimed = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_fast_claim_next", {
      method: "POST", body: JSON.stringify({ p_user_id: userId, p_worker_id: workerId }),
    });
    if (!claimed?.id) break;
    const job = await taskForUser(claimed.job_id, userId);
    const meta = job?.request_metadata?.item_metadata?.[claimed.normalized_url];
    if (!job || job.status === "cancelled" || !meta?.username || !meta?.shortcode) {
      await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items?id=eq." + claimed.id + "&user_id=eq." + userId, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: job?.status === "cancelled" ? "skipped" : "failed", processed_at: new Date().toISOString(), locked_at: null, locked_by: null, error_message: "Task was cancelled or saved Reel details are missing." }),
      });
      continue;
    }
    items.push({
      itemId: claimed.id, jobId: claimed.job_id, reelUrl: claimed.normalized_url, username: meta.username,
      shortcode: meta.shortcode, analysisId: meta.analysisId || null,
      analysisTargets: Array.isArray(meta.analysisTargets) ? meta.analysisTargets : null,
    });
  }
  return { items, resumedItemIds, batchSize: 5 };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (!PLATFORM_SECRET || !SESSIONS_SECRET || !PLATFORM_ANON_KEY) return fail("Fast Pub Run Edge Function secrets are not configured.", 503, "edge_secrets_missing");
  try {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const action = String(body.action || url.searchParams.get("action") || "");
    if (["claim", "heartbeat", "results"].includes(action)) {
      const helper = await authenticateHelper(req);
      if (!helper) return fail("Local Helper token is invalid or revoked.", 401, "helper_unauthorized");
      if (action === "claim") return response(await helperClaim(body, helper.userId));
      if (action === "heartbeat") {
        const workerId = typeof body.workerId === "string" ? body.workerId.trim() : "";
        const ids = Array.isArray(body.itemIds) ? body.itemIds : [];
        if (!/^[A-Za-z0-9_-]{12,80}$/.test(workerId) || ids.length > 5 || ids.some((x: unknown) => typeof x !== "string")) return fail("Invalid Local Helper heartbeat payload.");
        const renewed = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_fast_heartbeat", {
          method: "POST", body: JSON.stringify({ p_user_id: helper.userId, p_worker_id: workerId, p_item_ids: ids }),
        });
        return response({ renewed: renewed || [] });
      }
      if (!Array.isArray(body.results) || body.results.length < 1 || body.results.length > 5 || !/^[A-Za-z0-9_-]{12,80}$/.test(String(body.workerId || ""))) return fail("Submit between one and five Local Helper results.");
      const result = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_fast_submit_results", {
        method: "POST", body: JSON.stringify({ p_user_id: helper.userId, p_worker_id: body.workerId, p_results: body.results }),
      });
      return response(result);
    }
    const userId = await authenticateUser(req);
    if (!userId) return fail("A valid ReelData Platform session is required.", 401, "unauthenticated");
    if (action === "create") {
      const items = Array.isArray(body.items) ? body.items : [];
      const safeItems = items.map((i: any) => ({ reelUrl: i.reelUrl, username: i.username, shortcode: i.shortcode, analysisId: i.analysisId }));
      const job = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_create_pub_run_fast_task", {
        method: "POST", body: JSON.stringify({ p_user_id: userId, p_items: safeItems }),
      });
      return response(job);
    }
    if (action === "get") {
      const id = url.searchParams.get("id") || body.taskId || "";
      if (!id) return fail("Task ID is required.");
      const task = await taskForUser(id, userId);
      return task ? response(task) : fail("Task not found.", 404, "task_not_found");
    }
    if (action === "list") {
      const rawLimit = Number(url.searchParams.get("limit") || body.limit || 20);
      const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
      const jobs = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_jobs?" + qs({
        select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
        user_id: "eq." + userId, job_type: "in.(pub_run,pub_run_fast)", order: "created_at.desc", limit: String(limit),
      }));
      const tasks = await Promise.all((jobs || []).map((j: any) => taskForUser(j.id, userId)));
      return response({ items: tasks.filter(Boolean) });
    }
    return fail("Unknown Fast Pub Run action.");
  } catch (error) {
    const status = Number((error as any)?.status) || 500;
    console.error("[pub-run-fast]", error);
    return fail(error instanceof Error ? error.message : "Fast Pub Run request failed.", status);
  }
});
