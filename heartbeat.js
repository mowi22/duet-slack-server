// Control Room heartbeats: Duet reports its status to the Reserve Selects Control Room
// (an n8n webhook) through this server, so the ingest token stays on Railway and Duet
// never sees it.
//
// Env:
//   AGENT_STATUS_TOKEN  the Control Room ingest token, sent as the x-ingest-token header.
//                       Never logged, echoed or returned.
//   AGENT_STATUS_URL    optional; default is the Control Room webhook below.
//   AGENT_NAME          optional; the agent name sent with every heartbeat. Default "Duet".

export const DEFAULT_STATUS_URL = "https://reserveselects.app.n8n.cloud/webhook/agent-status";
export const DEFAULT_AGENT_NAME = "Duet";

export const STATUSES = ["working", "idle", "waiting", "error"];
export const DOMAINS = [
  "vault",
  "jira",
  "slack",
  "shopify",
  "railway",
  "github",
  "vinyl_sync",
  "mobile_app",
  "blender",
  "lovable_web",
];
export const MAX_TASK = 160;
const REF_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const TIMEOUT_MS = 10_000;

// Checks a heartbeat against the Control Room spec. Returns { ok, body } or { ok: false, errors }.
export function validateHeartbeat(input, { agent = DEFAULT_AGENT_NAME } = {}) {
  const errors = [];
  const hb = input && typeof input === "object" ? input : {};

  if (!STATUSES.includes(hb.status)) errors.push(`status must be one of ${STATUSES.join(", ")}`);
  if (!DOMAINS.includes(hb.domain)) errors.push(`domain must be one of ${DOMAINS.join(", ")}`);

  const task = typeof hb.task === "string" ? hb.task.trim() : "";
  if (!task) errors.push("task is required");
  else if (task.length > MAX_TASK) errors.push(`task must be ${MAX_TASK} characters or fewer`);
  else if (/[\r\n]/.test(task)) errors.push("task must be one line");

  let ref = "";
  if (hb.ref !== undefined && hb.ref !== null) {
    if (typeof hb.ref !== "string") errors.push("ref must be a string");
    else ref = hb.ref.trim();
  }
  if (ref && !REF_RE.test(ref)) errors.push("ref must be a Jira key like RS-233, or empty");

  if (hb.needs_you !== undefined && typeof hb.needs_you !== "boolean") errors.push("needs_you must be true or false");

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    body: { agent, status: hb.status, domain: hb.domain, task, ref, needs_you: hb.needs_you === true },
  };
}

// The token only travels over https (plain http is allowed for a local test server).
function safeUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

// Builds the sender. fetchImpl is injectable for tests.
export function makeHeartbeat(env = process.env, { fetchImpl = fetch, log = console, timeoutMs = TIMEOUT_MS } = {}) {
  const url = env.AGENT_STATUS_URL || DEFAULT_STATUS_URL;
  const agent = (env.AGENT_NAME || "").trim() || DEFAULT_AGENT_NAME;
  const urlOk = safeUrl(url);

  async function postOnce(body, token) {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-ingest-token": token },
        body: JSON.stringify(body),
        // Never follow a redirect: the token must reach only the configured webhook, and a
        // redirected 2xx would not mean the Control Room took the heartbeat.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: res.status >= 200 && res.status < 300, http_status: res.status };
    } catch (err) {
      // Only the error's name goes back; messages from fetch never carry the header, but stay safe.
      return { ok: false, http_status: null, error: err?.name === "TimeoutError" ? "timeout" : "network error" };
    }
  }

  return {
    agent,
    configured: () => Boolean(env.AGENT_STATUS_TOKEN),

    // Validates, then POSTs to the Control Room; retries once if the first try fails.
    // Never throws, so a heartbeat can't stop real work.
    async send(input) {
      const token = env.AGENT_STATUS_TOKEN || "";
      if (!token) {
        return { ok: false, error: "AGENT_STATUS_TOKEN is not set on the server. Nothing was sent." };
      }
      if (!urlOk) {
        return { ok: false, error: "AGENT_STATUS_URL must be an https address. Nothing was sent." };
      }
      const checked = validateHeartbeat(input, { agent });
      if (!checked.ok) return { ok: false, input_error: true, error: "invalid heartbeat", details: checked.errors };
      // Compare the raw text, before any escaping, with the token.
      if ([checked.body.task, checked.body.ref, checked.body.agent].some((v) => v.includes(token))) {
        return { ok: false, input_error: true, error: "heartbeat text must not contain the token. Nothing was sent." };
      }

      let attempt = await postOnce(checked.body, token);
      let attempts = 1;
      if (!attempt.ok) {
        attempt = await postOnce(checked.body, token);
        attempts = 2;
      }
      const result = { ok: attempt.ok, http_status: attempt.http_status, attempts, sent: checked.body };
      if (attempt.error) result.error = attempt.error;
      if (!attempt.ok) log.warn?.(`Control Room heartbeat failed after ${attempts} tries: ${attempt.http_status ?? attempt.error}`);
      return result;
    },
  };
}
