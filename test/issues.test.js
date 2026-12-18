import { test } from "node:test";
import assert from "node:assert/strict";
import {
  jiraKey,
  plainExcerpt,
  issueTitle,
  issueBody,
  issueMarker,
  makeIssueRouter,
  makeGitHub,
  GitHubError,
} from "../issues.js";
import { makeHandler, formatComment } from "../listener.js";
import { makeThreadTracker, rebuildFromSlack } from "../threads.js";

const D = "U0CLQPCQBCJ";
const M = "U0CL7D29R71";
const CH = "C0CMQ5LKYVC";
const ROOT = "1796222252.807169";
const T0 = 1796222300;
const quiet = { log() {}, error() {}, warn() {} };
const env = (event) => ({ ack: async () => {}, type: "events_api", body: { event } });
const bot = (o) => ({ type: "message", channel: CH, user: "U0DOT", bot_id: "BDOT", bot_profile: { name: "Dot" }, text: "", ...o });

// A fake GitHub: issues and comments in memory.
function fakeGitHub({ existing = [], failCreate } = {}) {
  const issues = [...existing];
  const comments = [];
  let next = 100;
  const calls = [];
  const gh = async (method, path, body) => {
    calls.push([method, path]);
    await new Promise((r) => setImmediate(r));
    if (method === "GET" && path.startsWith("/issues?")) return issues;
    if (method === "POST" && path === "/issues") {
      if (failCreate) throw new GitHubError(`GitHub POST /issues failed: ${failCreate}`, failCreate);
      const it = { number: next++, ...body };
      issues.push(it);
      return it;
    }
    const m = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (method === "POST" && m) {
      comments.push({ issue: Number(m[1]), body: body.body });
      return { html_url: `https://github.com/x/y/issues/${m[1]}#c${comments.length}` };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { gh, issues, comments, calls };
}

const fakeSlack = (roots = {}) => async (method, params) => {
  if (method === "conversations.info") return { channel: { id: params.channel, name: "shopify" } };
  if (method === "conversations.replies") return { messages: roots[params.ts] ? [{ ts: params.ts, text: roots[params.ts] }] : [] };
  throw new Error(method);
};

test("jiraKey and titles: key first, then channel and a plain excerpt", () => {
  assert.equal(jiraKey("RS-189 QA thread for checkout"), "RS-189");
  assert.equal(jiraKey("see rs-189"), "");
  assert.equal(jiraKey("XRS-12"), "");
  assert.equal(
    issueTitle({ rootText: "*RS-189* checkout fallback <@U0CLQPCQBCJ> please <https://x.test|look>", channelName: "shopify", channel: CH }),
    "RS-189 · #shopify · checkout fallback please look"
  );
  assert.equal(issueTitle({ rootText: "Weekly coffee restock\nline two", channelName: "coffee", channel: "C1" }), "#coffee · Weekly coffee restock line two");
  assert.equal(issueTitle({ rootText: "", channel: "C1" }), "#C1 · thread C1");
  assert.equal(issueTitle({ rootText: "*RS-198 · AMS stock mismatches*", channelName: "vinyl-sync" }), "RS-198 · #vinyl-sync · AMS stock mismatches");
  assert.equal(
    issueTitle({ rootText: "*<https://x.atlassian.net/browse/RS-197|RS-197> · AMS tracklists*", channelName: "vinyl" }),
    "RS-197 · #vinyl · AMS tracklists"
  );
  assert.equal(Array.from(plainExcerpt("a".repeat(200))).length, 70);
  assert.match(issueBody({ channel: CH, threadTs: ROOT, channelName: "shopify" }), /^<!-- slack-thread:C0CMQ5LKYVC:1796222252\.807169 -->\n/);
});

test("router: a thread gets one issue, even for replies arriving together", async () => {
  const g = fakeGitHub();
  const router = makeIssueRouter({ gh: g.gh, slack: fakeSlack({ [ROOT]: "RS-189 checkout sold-out fallback" }), log: quiet });
  const reply = (ts) => bot({ ts, thread_ts: ROOT, text: "update" });
  const [a, b] = await Promise.all([router.route(reply("1796222300.1"), "one"), router.route(reply("1796222300.2"), "two")]);
  const c = await router.route(reply("1796222300.3"), "three");
  assert.equal(g.issues.length, 1);
  assert.equal(g.issues[0].title, "RS-189 · #shopify · checkout sold-out fallback");
  assert.deepEqual(g.issues[0].labels, ["shopify", "slack-thread"]);
  assert.ok(g.issues[0].body.includes(issueMarker(CH, ROOT)));
  assert.deepEqual([a.issue, b.issue, c.issue], [100, 100, 100]);
  assert.deepEqual(g.comments.map((x) => x.body), ["one", "two", "three"]);
});

test("router: DMs and top-level messages without a followed thread stay on the inbox PR", async () => {
  const g = fakeGitHub();
  const threads = makeThreadTracker({ now: () => T0 });
  const router = makeIssueRouter({ gh: g.gh, slack: fakeSlack(), threads, log: quiet });
  assert.equal(await router.route({ channel: "D0CL9HPSCHM", channel_type: "im", ts: "1.1", text: "hi" }, "x"), null);
  assert.equal(await router.route({ channel: CH, ts: "1796222300.5", text: "top level" }, "x"), null);
  assert.equal(await router.route({ channel: CH, ts: "1796222300.6", thread_ts: "1796222300.6", text: "own root" }, "x"), null);
  threads.follow(CH, "1796222300.7", T0);
  const r = await router.route({ channel: CH, ts: "1796222300.7", text: "RS-200 new ticket" }, "root");
  assert.equal(r.issue, 100);
  assert.equal(g.issues[0].title, "RS-200 · #shopify · new ticket");
});

test("router: rebuilds the map from issue markers on restart, skipping pull requests", async () => {
  const g = fakeGitHub({
    existing: [
      { number: 7, body: `${issueMarker(CH, ROOT)}\nSlack thread` },
      { number: 1, body: issueMarker(CH, "1796000000.1"), pull_request: {} },
      { number: 8, body: "no marker" },
    ],
  });
  const router = makeIssueRouter({ gh: g.gh, slack: fakeSlack(), log: quiet });
  await router.rebuild();
  assert.equal(router.size, 1);
  const r = await router.route(bot({ ts: "1796222400.1", thread_ts: ROOT, text: "later" }), "later");
  assert.equal(r.issue, 7);
  assert.equal(g.issues.length, 3); // nothing new opened
});

test("router: without Issues permission it hands back to the inbox PR and retries later", async () => {
  let t = T0;
  const g = fakeGitHub({ failCreate: 403 });
  const state = { status: "off", issues: 0 };
  const router = makeIssueRouter({ gh: g.gh, slack: fakeSlack(), log: quiet, now: () => t, state });
  const reply = bot({ ts: "1796222300.1", thread_ts: ROOT, text: "x" });
  assert.equal(await router.route(reply, "x"), null);
  assert.match(state.status, /Issues: read and write/);
  const before = g.calls.length;
  assert.equal(await router.route(reply, "x"), null); // blocked: no GitHub call
  assert.equal(g.calls.length, before);
  t += 31 * 60;
  await router.route(reply, "x");
  assert.ok(g.calls.length > before); // tried again
});

test("router: a 5xx is an error for the caller, not a permission block", async () => {
  const gh = async (method, path) => {
    if (method === "GET") return [];
    throw new GitHubError("boom", 502);
  };
  const router = makeIssueRouter({ gh, slack: fakeSlack(), log: quiet });
  await assert.rejects(router.route(bot({ ts: "1796222300.1", thread_ts: ROOT }), "x"), /boom/);
});

test("makeGitHub: sends the token and JSON, and doesn't retry a 403", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init]);
    return { ok: false, status: 403, text: async () => "Resource not accessible" };
  };
  const gh = makeGitHub({ token: "t", repo: "mowi22/duet-slack-server", fetchImpl, sleep: async () => {} });
  await assert.rejects(gh("POST", "/issues", { title: "x" }), (e) => e.status === 403);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], "https://api.github.com/repos/mowi22/duet-slack-server/issues");
  assert.equal(seen[0][1].headers.Authorization, "Bearer t");
});

function setup({ failCreate, pointers } = {}) {
  const g = fakeGitHub({ failCreate });
  const posted = [];
  const threads = makeThreadTracker({ now: () => T0 });
  const router = makeIssueRouter({ gh: g.gh, slack: fakeSlack({ [ROOT]: "RS-189 checkout fallback" }), threads, log: quiet });
  const handle = makeHandler({ comment: async (b) => (posted.push(b), "pr-url"), log: quiet, threads, router, pointers });
  return { g, posted, threads, handle };
}

test("handler: a root naming a Jira key is followed and relayed from its first message", async () => {
  const { g, posted, threads, handle } = setup();
  await handle(env(bot({ ts: ROOT, text: "RS-189 QA thread: checkout sold-out fallback" })));
  assert.equal(threads.has(CH, ROOT), true);
  await handle(env(bot({ ts: "1796222300.1", thread_ts: ROOT, user: "U0GROK", bot_id: "BGROK", bot_profile: { name: "Grokbot" }, text: "picked up" })));
  await handle(env({ type: "message", channel: CH, ts: "1796222300.2", thread_ts: ROOT, user: "U0PERSON", text: "same here" }));
  assert.equal(g.issues.length, 1);
  assert.equal(g.comments.length, 3);
  assert.match(g.comments[0].body, /^\*\*Relayed Slack message\*\* \(thread\) · channel `C0CMQ5LKYVC` · ts `1796222252\.807169` · thread_ts `none` · from bot `Dot`\n/);
  assert.match(g.comments[1].body, /from bot `Grokbot`/);
  assert.match(g.comments[2].body, /from user `U0PERSON`/);
  // The inbox PR gets one-line pointers, with no Slack text.
  assert.equal(posted.length, 3);
  assert.match(posted[1], /^\*\*Relayed Slack message\*\* \(thread\) · channel `C0CMQ5LKYVC` · ts `1796222300\.1` · thread_ts `1796222252\.807169` · from bot `Grokbot` · issue #100\n/);
  assert.doesNotMatch(posted[1], /picked up/);
});

test("handler: a top-level Duet tag from someone else starts a thread; an untagged root without a key doesn't", async () => {
  const { g, posted, threads, handle } = setup();
  await handle(env({ type: "message", channel: CH, ts: "1796222500.1", user: "U0PERSON", text: `<@${D}> can you look?` }));
  assert.equal(threads.has(CH, "1796222500.1"), true);
  await handle(env(bot({ ts: "1796222500.2", text: "status: all green" })));
  assert.equal(threads.has(CH, "1796222500.2"), false);
  await handle(env(bot({ ts: "1796222500.3", thread_ts: "1796222500.2", text: "reply" })));
  assert.equal(g.comments.length, 1);
  assert.equal(posted.length, 1);
});

test("handler: DMs and Montique's top-level messages stay whole on the inbox PR", async () => {
  const { g, posted, handle } = setup();
  await handle(env({ type: "message", channel: "D0CL9HPSCHM", channel_type: "im", user: M, ts: "1796222600.1", text: "hi Duet" }));
  await handle(env({ type: "message", channel: CH, user: M, ts: "1796222600.2", text: "the beans arrived" }));
  assert.equal(g.issues.length, 0);
  assert.equal(posted.length, 2);
  assert.match(posted[0], /hi Duet/);
  assert.match(posted[1], /the beans arrived/);
});

test("handler: without Issues permission the full relay lands on the inbox PR", async () => {
  const { posted, handle } = setup({ failCreate: 403 });
  const ev = bot({ ts: "1796222300.1", thread_ts: ROOT, text: `<@${D}> QA passed` });
  await handle(env(ev));
  assert.equal(posted.length, 1);
  assert.equal(posted[0], formatComment(ev, "bot-mention"));
});

test("handler: pointers can be turned off", async () => {
  const { g, posted, handle } = setup({ pointers: false });
  await handle(env(bot({ ts: "1796222300.1", thread_ts: ROOT, text: `<@${D}> QA passed` })));
  assert.equal(g.comments.length, 1);
  assert.equal(posted.length, 0);
});

test("rebuildFromSlack: also re-follows threads whose root names a Jira key", async () => {
  const now = () => T0;
  const tracker = makeThreadTracker({ now });
  const slack = async (method) => {
    if (method === "auth.test") return { user_id: D, bot_id: "BDUET" };
    if (method === "users.conversations") return { channels: [{ id: CH }] };
    if (method === "conversations.history")
      return { messages: [{ ts: ROOT, text: "RS-189 QA thread", user: "U0DOT" }, { ts: "1796222000.1", text: "no key" }] };
    return { messages: [] };
  };
  await rebuildFromSlack({ slack, tracker, now, sleep: async () => {}, log: quiet });
  assert.equal(tracker.has(CH, ROOT), true);
  assert.equal(tracker.has(CH, "1796222000.1"), false);
});

test("threadOf: group DM threads get issues, 1:1 DMs don't", async () => {
  const { makeIssueRouter } = await import("../issues.js");
  const router = makeIssueRouter({ gh: async () => [], log: { log() {}, error() {} } });
  assert.equal(router.threadOf({ channel: "C0GROUPDM1", channel_type: "mpim", ts: "2.0", thread_ts: "1.0" }), "1.0");
  assert.equal(router.threadOf({ channel: "G0OLDGROUP", channel_type: "mpim", ts: "2.0", thread_ts: "1.0" }), "1.0");
  assert.equal(router.threadOf({ channel: "D0OTHER", channel_type: "im", ts: "2.0", thread_ts: "1.0" }), null);
  assert.equal(router.threadOf({ channel: "C0CHAN", channel_type: "im", ts: "2.0", thread_ts: "1.0" }), null);
});
