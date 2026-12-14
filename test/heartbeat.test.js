import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHeartbeat, validateHeartbeat, DEFAULT_STATUS_URL } from "../heartbeat.js";

const TOKEN = "test-token-abc123-never-shown";
const good = { status: "idle", domain: "slack", task: "Status reporting set up", ref: "", needs_you: false };
const quiet = { warn() {} };

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) throw next;
    return { ok: next >= 200 && next < 300, status: next };
  };
  return { fn, calls };
}

test("sends the spec body with the token header to the Control Room", async () => {
  const f = fakeFetch([200]);
  const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: f.fn, log: quiet });
  const r = await hb.send(good);
  assert.equal(r.ok, true);
  assert.equal(r.http_status, 200);
  assert.equal(r.attempts, 1);
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0];
  assert.equal(url, DEFAULT_STATUS_URL);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.headers["x-ingest-token"], TOKEN);
  assert.equal(init.redirect, "manual");
  assert.deepEqual(JSON.parse(init.body), { agent: "Duet", ...good });
});

test("the token never appears in the result", async () => {
  for (const responses of [[200], [500, 500], [new Error(`boom ${TOKEN}`)]]) {
    const f = fakeFetch(responses);
    const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: f.fn, log: quiet });
    const r = await hb.send(good);
    assert.ok(!JSON.stringify(r).includes(TOKEN));
  }
});

test("retries once on a failed POST, then reports the code", async () => {
  const f = fakeFetch([502, 200]);
  const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: f.fn, log: quiet });
  const r = await hb.send(good);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.equal(r.http_status, 200);

  const g = fakeFetch([403, 403, 403]);
  const hb2 = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: g.fn, log: quiet });
  const r2 = await hb2.send(good);
  assert.equal(r2.ok, false);
  assert.equal(r2.attempts, 2);
  assert.equal(r2.http_status, 403);
  assert.equal(g.calls.length, 2);
});

test("a redirect is a failure, never followed", async () => {
  const f = fakeFetch([302, 302]);
  const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: f.fn, log: quiet });
  const r = await hb.send(good);
  assert.equal(r.ok, false);
  assert.equal(r.http_status, 302);
  assert.ok(f.calls.every((c) => c.init.redirect === "manual"));
});

test("a network error never throws", async () => {
  const f = fakeFetch([new Error("ECONNRESET")]);
  const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: f.fn, log: quiet });
  const r = await hb.send(good);
  assert.equal(r.ok, false);
  assert.equal(r.http_status, null);
  assert.equal(r.error, "network error");
  assert.equal(f.calls.length, 2);
});

test("without AGENT_STATUS_TOKEN nothing is sent", async () => {
  const f = fakeFetch([200]);
  const hb = makeHeartbeat({}, { fetchImpl: f.fn, log: quiet });
  assert.equal(hb.configured(), false);
  const r = await hb.send(good);
  assert.equal(r.ok, false);
  assert.match(r.error, /AGENT_STATUS_TOKEN is not set/);
  assert.equal(f.calls.length, 0);
});

test("agent name and URL come from env", async () => {
  const f = fakeFetch([200]);
  const hb = makeHeartbeat(
    { AGENT_STATUS_TOKEN: TOKEN, AGENT_NAME: "Duet 2", AGENT_STATUS_URL: "https://example.test/hook" },
    { fetchImpl: f.fn, log: quiet }
  );
  await hb.send({ ...good, agent: "Someone else" });
  assert.equal(f.calls[0].url, "https://example.test/hook");
  assert.equal(JSON.parse(f.calls[0].init.body).agent, "Duet 2");
});

test("refuses a heartbeat whose text holds the token, even one with quotes", async () => {
  for (const token of [TOKEN, 'tok"en\\x']) {
    const f = fakeFetch([200]);
    const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: token }, { fetchImpl: f.fn, log: quiet });
    const r = await hb.send({ ...good, task: `token is ${token}` });
    assert.equal(r.ok, false);
    assert.equal(r.input_error, true);
    assert.equal(f.calls.length, 0);
    assert.ok(!JSON.stringify(r).includes(JSON.stringify(token).slice(1, -1)));
  }
});

test("never sends the token over plain http to another host", async () => {
  for (const [url, sent] of [
    ["http://example.test/hook", false],
    ["not a url", false],
    ["http://127.0.0.1:4999/hook", true],
    ["https://example.test/hook", true],
  ]) {
    const f = fakeFetch([200]);
    const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN, AGENT_STATUS_URL: url }, { fetchImpl: f.fn, log: quiet });
    const r = await hb.send(good);
    assert.equal(r.ok, sent, url);
    assert.equal(f.calls.length, sent ? 1 : 0, url);
  }
});

test("a non-string ref is a validation error, not a crash", async () => {
  const f = fakeFetch([200]);
  const hb = makeHeartbeat({ AGENT_STATUS_TOKEN: TOKEN }, { fetchImpl: f.fn, log: quiet });
  const r = await hb.send({ ...good, ref: { toString: null } });
  assert.equal(r.ok, false);
  assert.equal(r.input_error, true);
  assert.equal(f.calls.length, 0);
});

test("validates status, domain, task, ref and needs_you", () => {
  assert.equal(validateHeartbeat(good).ok, true);
  assert.equal(validateHeartbeat({ ...good, status: "busy" }).ok, false);
  assert.equal(validateHeartbeat({ ...good, domain: "lovable" }).ok, false);
  assert.equal(validateHeartbeat({ ...good, domain: "lovable_web" }).ok, true);
  assert.equal(validateHeartbeat({ ...good, task: "" }).ok, false);
  assert.equal(validateHeartbeat({ ...good, task: "x".repeat(161) }).ok, false);
  assert.equal(validateHeartbeat({ ...good, task: "two\nlines" }).ok, false);
  assert.equal(validateHeartbeat({ ...good, ref: "RS-233" }).ok, true);
  assert.equal(validateHeartbeat({ ...good, ref: "see RS-233" }).ok, false);
  assert.equal(validateHeartbeat({ ...good, needs_you: "yes" }).ok, false);
  const { body } = validateHeartbeat({ status: "waiting", domain: "jira", task: "  Needs a pick  " });
  assert.deepEqual(body, { agent: "Duet", status: "waiting", domain: "jira", task: "Needs a pick", ref: "", needs_you: false });
});
