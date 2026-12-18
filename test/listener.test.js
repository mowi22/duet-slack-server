import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, botName, makeDeduper, formatComment, makeInbox, makeHandler, truncate, startListener } from "../listener.js";

const M = "U0CL7D29R71";
const D = "U0CLQPCQBCJ";
const DM = "D0CL9HPSCHM";
const CH = "C0CL7EC8TLP";

const msg = (o) => ({ type: "message", user: M, channel: CH, ts: "1795600000.000100", text: "", ...o });

test("classify: Montique in the Duet DM is relayed", () => {
  assert.equal(classify(msg({ channel: DM, channel_type: "im", text: "hey" })), "dm");
  assert.equal(classify(msg({ channel: DM, subtype: "file_share", text: "" })), "dm");
});

test("classify: channel messages are mention, here or general", () => {
  assert.equal(classify(msg({ text: `<@${D}> catch up` })), "mention");
  assert.equal(classify(msg({ text: `<@${D}|Duet> catch up` })), "mention");
  assert.equal(classify({ ...msg({ text: `hi <@${D}>` }), type: "app_mention" }), "mention");
  assert.equal(classify(msg({ text: "<!here> new shipment", thread_ts: "1795500000.1" })), "here");
  assert.equal(classify(msg({ text: "<!here|here> new shipment" })), "here");
  assert.equal(classify(msg({ text: "no ping" })), "general");
  assert.equal(classify(msg({ text: "the beans arrived", thread_ts: "1795500000.1" })), "general");
  assert.equal(classify(msg({ subtype: "file_share", text: "" })), "general");
  assert.equal(classify(msg({ text: "<!channel> loud" })), "general");
  assert.equal(classify(msg({ text: "<@U0OTHER> not Duet" })), null);
  assert.equal(classify(msg({ text: "<!subteam^S1|@baristas> heads up" })), null);
});

test("classify: a literal @here word counts, not an email or a longer word", () => {
  assert.equal(classify(msg({ text: "@here everyone say hello don’t be shy", thread_ts: "1795561337.529099" })), "here");
  assert.equal(classify(msg({ text: "hey @HERE, look" })), "here");
  assert.equal(classify(msg({ text: "(@here)" })), "here");
  assert.equal(classify(msg({ text: "write me@here.com" })), "general");
  assert.equal(classify(msg({ text: "@hereford cattle" })), "general");
  assert.equal(classify(msg({ text: "@@here" })), "general");
  assert.equal(classify(msg({ user: "U0OTHER", text: "@here hi" })), null);
});

test("classify: ignores other people, bots, edits, deletes and other DMs", () => {
  assert.equal(classify(msg({ user: "U0OTHER", text: `<@${D}> hi` })), null);
  assert.equal(classify(msg({ channel: DM, user: "U0OTHER", text: "hi" })), null);
  assert.equal(classify(msg({ user: "U0MUSE", bot_id: "BMUSE", text: "no mention" })), null);
  assert.equal(classify(msg({ subtype: "message_changed", text: `<@${D}> hi` })), null);
  assert.equal(classify(msg({ subtype: "message_deleted" })), null);
  assert.equal(classify(msg({ channel: "D0OTHERDM", channel_type: "im", text: `<@${D}> hi` })), null);
  assert.equal(classify({ type: "reaction_added", user: M }), null);
  assert.equal(classify(undefined), null);
});

const bot = (o) => ({ type: "message", channel: CH, ts: "1795600000.000200", user: "U0MUSE", bot_id: "BMUSE", bot_profile: { name: "Muse" }, text: "", ...o });

test("classify: another bot's @Duet mention in a channel is relayed", () => {
  assert.equal(classify(bot({ text: `<@${D}> can you check the vault?` })), "bot-mention");
  assert.equal(classify(bot({ text: `hey <@${D}|Duet>`, thread_ts: "1795500000.1" })), "bot-mention");
  assert.equal(classify({ ...bot({ text: `<@${D}> hi` }), type: "app_mention" }), "bot-mention");
  assert.equal(classify({ type: "message", subtype: "bot_message", channel: CH, ts: "1.2", bot_id: "BGROK", username: "Grokbot", text: `<@${D}> ping` }), "bot-mention");
});

test("classify: bots without a Duet mention, Duet itself, bot DMs and bot edits are ignored", () => {
  assert.equal(classify(bot({ text: "general chatter" })), null);
  assert.equal(classify(bot({ text: "<!here> heads up" })), null);
  assert.equal(classify(bot({ text: "@here heads up" })), null);
  assert.equal(classify(bot({ text: "<@U0OTHER> not Duet" })), null);
  assert.equal(classify(bot({ user: D, bot_profile: { name: "Duet" }, text: `<@${D}> self` })), null);
  assert.equal(classify(bot({ user: "U0X", bot_profile: { name: "duet" }, text: `<@${D}> self` })), null);
  assert.equal(classify(bot({ channel: DM, text: `<@${D}> hi` })), null);
  assert.equal(classify(bot({ channel: "D0OTHER", channel_type: "im", text: `<@${D}> hi` })), null);
  assert.equal(classify(bot({ subtype: "message_changed", text: `<@${D}> hi` })), null);
});

test("botName and formatComment label the sending bot", () => {
  assert.equal(botName(bot({})), "Muse");
  assert.equal(botName({ bot_id: "BGROK", username: "Grokbot" }), "Grokbot");
  assert.equal(botName({ bot_id: "BX" }), "BX");
  assert.equal(botName(msg({})), "");
  const body = formatComment(bot({ text: `<@${D}> hi`, bot_profile: { name: "Mu`se\nx" } }), "bot-mention");
  assert.match(body, /^\*\*Relayed Slack message\*\* \(bot-mention\) · channel `C0CL7EC8TLP` · ts `1795600000\.000200` · thread_ts `none` · from bot `Musex`\n/);
  assert.doesNotMatch(formatComment(msg({ text: "hi" }), "general"), /from bot/);
});

test("deduper forgets the oldest past its size", () => {
  const d = makeDeduper(2);
  d.add("a");
  d.add("b");
  d.add("c");
  assert.equal(d.has("a"), false);
  assert.equal(d.has("c"), true);
  assert.equal(d.size, 2);
});

test("formatComment marks it as relayed and fences the text", () => {
  const body = formatComment(msg({ text: "use ``` and @octocat #1", thread_ts: "1795500000.000001" }), "mention");
  assert.match(body, /^\*\*Relayed Slack message\*\* \(mention\) · channel `C0CL7EC8TLP` · ts `1795600000\.000100` · thread_ts `1795500000\.000001`/);
  assert.match(body, /\n````text\nuse ``` and @octocat #1\n````$/);
  const top = formatComment(msg({ channel: DM, text: "hi" }), "dm");
  assert.match(top, /thread_ts `none`/);
});

test("truncate keeps long text short", () => {
  const t = truncate("x".repeat(2000), 1500);
  assert.ok(t.startsWith("x".repeat(1500)));
  assert.match(t, /\[\.\.\. 500 more characters\]$/);
  assert.equal(truncate("short"), "short");
});

test("makeInbox posts to the PR's issue comments and retries a 5xx once", async () => {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    n++;
    if (n === 1) return { ok: false, status: 502, text: async () => "bad gateway" };
    return { ok: true, status: 201, json: async () => ({ html_url: "https://github.com/x/y/pull/3#issuecomment-1" }) };
  };
  const comment = makeInbox({ token: "t", repo: "mowi22/duet-slack-server", pr: "3", fetchImpl, sleep: async () => {} });
  const url = await comment("hello");
  assert.equal(url, "https://github.com/x/y/pull/3#issuecomment-1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://api.github.com/repos/mowi22/duet-slack-server/issues/3/comments");
  assert.equal(calls[0].init.headers.Authorization, "Bearer t");
  assert.deepEqual(JSON.parse(calls[0].init.body), { body: "hello" });
});

test("makeInbox doesn't retry a 401", async () => {
  let n = 0;
  const fetchImpl = async () => {
    n++;
    return { ok: false, status: 401, text: async () => "Bad credentials" };
  };
  const comment = makeInbox({ token: "t", repo: "a/b", pr: "1", fetchImpl, sleep: async () => {} });
  await assert.rejects(comment("x"), /401/);
  assert.equal(n, 1);
});

const quiet = { log() {}, error() {}, warn() {} };

test("handler acks every envelope and relays each message once", async () => {
  const posted = [];
  let acks = 0;
  const handle = makeHandler({ comment: async (b) => (posted.push(b), "url"), log: quiet });
  const ack = async () => acks++;
  const ev = msg({ text: `<@${D}> catch up` });
  // Slack sends both message and app_mention for one mention, plus a retry.
  await handle({ ack, type: "events_api", body: { event: ev } });
  await handle({ ack, type: "events_api", body: { event: { ...ev, type: "app_mention" } } });
  await handle({ ack, type: "events_api", body: { event: ev }, retry_num: 1 });
  await handle({ ack, type: "events_api", body: { event: msg({ user: "U0OTHER", text: `<@${D}> hi` }) } });
  await handle({ ack, type: "hello", body: {} });
  assert.equal(acks, 5);
  assert.equal(posted.length, 1);
});

test("handler survives a failed ack and a failed comment, and retries later", async () => {
  let fail = true;
  const posted = [];
  const handle = makeHandler({
    comment: async (b) => {
      if (fail) throw new Error("GitHub down");
      posted.push(b);
      return "url";
    },
    log: quiet,
  });
  const ack = async () => {
    throw new Error("socket closed");
  };
  const ev = msg({ channel: DM, text: "hi" });
  assert.equal(await handle({ ack, type: "events_api", body: { event: ev } }), null);
  fail = false;
  assert.equal(await handle({ ack, type: "events_api", body: { event: ev } }), "url");
  assert.equal(posted.length, 1);
});

test("startListener stays off without settings", async () => {
  assert.equal(await startListener({}, quiet), null);
  assert.equal(await startListener({ SLACK_APP_TOKEN: "xoxb-nope" }, quiet), null);
  assert.equal(await startListener({ SLACK_APP_TOKEN: "xapp-1", GITHUB_TOKEN: "g" }, quiet), null);
  assert.equal(await startListener({ SLACK_APP_TOKEN: "xapp-1", GITHUB_TOKEN: "g", INBOX_PR: "abc" }, quiet), null);
});

test("the Slack client loads and constructs on this Node version", async () => {
  const { SocketModeClient, LogLevel } = await import("@slack/socket-mode");
  const client = new SocketModeClient({ appToken: "xapp-1-test", logLevel: LogLevel.ERROR });
  assert.equal(typeof client.start, "function");
});

// Railway picks the Node version from engines.node. Every installed package's
// minimum Node must be at or below ours, or it can fail to load in production
// (undici 8 needs 22.19; Railway's Node 20 broke the listener).
test("engines.node covers every installed dependency's minimum Node", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const root = new URL("..", import.meta.url).pathname;
  const min = (range) => {
    const m = /^\s*>=?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(range || "");
    return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
  };
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const ours = min(JSON.parse(await readFile(join(root, "package.json"), "utf8")).engines.node);
  assert.ok(ours, "engines.node should be a >= range");
  const dirs = [];
  for (const name of await readdir(join(root, "node_modules"))) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) for (const sub of await readdir(join(root, "node_modules", name))) dirs.push(`${name}/${sub}`);
    else dirs.push(name);
  }
  const tooNew = [];
  for (const dir of dirs) {
    let pkg;
    try {
      pkg = JSON.parse(await readFile(join(root, "node_modules", dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    const theirs = min(pkg.engines?.node);
    if (theirs && cmp(theirs, ours) > 0) tooNew.push(`${dir} needs ${pkg.engines.node}`);
  }
  assert.deepEqual(tooNew, []);
});

// ---------- Thread following (1.5.0) ----------

import { makeThreadTracker } from "../threads.js";

const ROOT = "1795500000.000001";
const T0 = 1795600100;
const env = (event) => ({ ack: async () => {}, type: "events_api", body: { event } });
const followSetup = () => {
  const posted = [];
  const threads = makeThreadTracker({ now: () => T0 });
  const handle = makeHandler({ comment: async (b) => (posted.push(b), "url"), log: quiet, threads });
  return { posted, threads, handle };
};

test("thread following: a bot reply without a Duet tag is relayed once Duet posted in the thread", async () => {
  const { posted, threads, handle } = followSetup();
  const dotReply = bot({ ts: "1795600000.000300", thread_ts: ROOT, user: "U0DOT", bot_id: "BDOT", bot_profile: { name: "Dot" }, text: "QA done" });
  await handle(env(dotReply));
  assert.equal(posted.length, 0); // not followed yet: today's behavior
  // Duet's own reply marks the thread, and is not relayed.
  await handle(env({ type: "message", channel: CH, ts: "1795600000.000250", thread_ts: ROOT, user: D, bot_id: "BDUET", bot_profile: { name: "Duet" }, text: "on it" }));
  assert.equal(posted.length, 0);
  assert.equal(threads.has(CH, ROOT), true);
  await handle(env({ ...dotReply, ts: "1795600000.000400" }));
  assert.equal(posted.length, 1);
  assert.match(posted[0], /^\*\*Relayed Slack message\*\* \(thread\) · channel `C0CL7EC8TLP` · ts `1795600000\.000400` · thread_ts `1795500000\.000001` · from bot `Dot`\n/);
  assert.match(posted[0], /\nThread context from someone other than Montique, not an ask\.\n/);
});

test("thread following: a Duet mention starts it, and other people's replies are labelled", async () => {
  const { posted, threads, handle } = followSetup();
  await handle(env(msg({ ts: "1795600000.000100", thread_ts: ROOT, text: `<@${D}> look at this` })));
  assert.equal(threads.has(CH, ROOT), true);
  await handle(env(msg({ ts: "1795600000.000500", thread_ts: ROOT, user: "U0PERSON", text: "I can help too" })));
  // Montique tagging someone else is still relayed inside a followed thread.
  await handle(env(msg({ ts: "1795600000.000600", thread_ts: ROOT, text: "<@U0PERSON> thanks" })));
  assert.equal(posted.length, 3);
  assert.match(posted[0], /\(mention\).* · from Montique\n/);
  assert.match(posted[1], /\(thread\).* · from user `U0PERSON`\n/);
  assert.match(posted[1], /not an ask/);
  assert.match(posted[2], /\(thread\).* · from Montique\n/);
  assert.doesNotMatch(posted[2], /not an ask/);
});

test("thread following: a bot mention starts it; top-level posts and untouched threads stay as today", async () => {
  const { posted, threads, handle } = followSetup();
  await handle(env(bot({ ts: "1795600000.000100", text: `<@${D}> can you take this?` })));
  assert.equal(threads.has(CH, "1795600000.000100"), true); // a top-level tag starts a thread under it
  await handle(env(bot({ ts: "1795600000.000700", text: "a new top-level post" })));
  await handle(env(bot({ ts: "1795600000.000800", thread_ts: "1795400000.000001", text: "other thread" })));
  await handle(env(msg({ ts: "1795600000.000900", thread_ts: "1795400000.000001", user: "U0PERSON", text: "other thread" })));
  assert.equal(posted.length, 1);
  await handle(env(bot({ ts: "1795600000.001000", thread_ts: "1795600000.000100", user: "U0DOT", bot_id: "BDOT", bot_profile: { name: "Dot" }, text: "reply" })));
  assert.equal(posted.length, 2);
});

test("thread following: no double relay for a mention, and edits, DMs and Duet's posts are skipped", async () => {
  const { posted, threads, handle } = followSetup();
  threads.follow(CH, ROOT, T0);
  const ev = msg({ ts: "1795600000.001100", thread_ts: ROOT, text: `<@${D}> again` });
  await handle(env(ev));
  await handle(env({ ...ev, type: "app_mention" }));
  await handle(env(ev));
  await handle(env(msg({ ts: "1795600000.001200", thread_ts: ROOT, subtype: "message_changed", user: "U0PERSON" })));
  await handle(env(msg({ ts: "1795600000.001300", thread_ts: ROOT, user: D, text: "Duet without bot fields" })));
  await handle(env(msg({ channel: "D0OTHER", channel_type: "im", ts: "1795600000.001400", thread_ts: ROOT, user: "U0PERSON" })));
  assert.equal(posted.length, 1);
  assert.match(posted[0], /\(mention\)/);
});

test("thread following: off without a tracker, and a thread goes quiet after 7 days", async () => {
  const posted = [];
  const plain = makeHandler({ comment: async (b) => (posted.push(b), "url"), log: quiet });
  await plain(env({ type: "message", channel: CH, ts: "1795600000.000250", thread_ts: ROOT, user: D, bot_id: "BDUET", text: "hi" }));
  await plain(env(bot({ ts: "1795600000.000300", thread_ts: ROOT, text: "no tag" })));
  assert.equal(posted.length, 0);

  let t = T0;
  const threads = makeThreadTracker({ now: () => t });
  const handle = makeHandler({ comment: async (b) => (posted.push(b), "url"), log: quiet, threads });
  await handle(env({ type: "message", channel: CH, ts: String(t), thread_ts: ROOT, user: D, bot_id: "BDUET", text: "hi" }));
  t += 8 * 86400;
  await handle(env(bot({ ts: String(t), thread_ts: ROOT, text: "late reply" })));
  assert.equal(posted.length, 0);
});

// ---------- Group DMs (mpim) ----------

const GDM = "C0GROUPDM1"; // a group DM with Montique, Dot and Duet
const gmsg = (o) => msg({ channel: GDM, channel_type: "mpim", ...o });

test("group DM: Montique's messages count like a channel's", () => {
  assert.equal(classify(gmsg({ text: "Dot, can you two sort this out?" })), "general");
  assert.equal(classify(gmsg({ text: `<@${D}> check the AMS feed` })), "mention");
  assert.equal(classify(gmsg({ text: "<!here> both of you" })), "here");
  assert.equal(classify(gmsg({ text: "<@U0DOT> this one is yours" })), null); // addressed to Dot only
  assert.equal(classify(gmsg({ channel: "G0OLDGROUP", text: "old-style group DM id" })), "general");
  assert.equal(classify(gmsg({ user: "U0OTHER", text: `<@${D}> hi` })), null);
  assert.equal(classify(gmsg({ subtype: "message_changed", text: "edit" })), null);
});

test("group DM: a bot's @Duet counts, a bot without the tag doesn't; 1:1 DMs stay ignored", () => {
  const gbot = (o) => bot({ channel: GDM, channel_type: "mpim", user: "U0DOT", bot_id: "BDOT", bot_profile: { name: "Dot" }, ...o });
  assert.equal(classify(gbot({ text: `<@${D}> QA is done` })), "bot-mention");
  assert.equal(classify(gbot({ text: "QA is done" })), null);
  assert.equal(classify(gbot({ bot_profile: { name: "Duet" }, text: `<@${D}> self` })), null);
  // 1:1 DMs that aren't the Duet DM: ignored for Montique and bots alike.
  assert.equal(classify(msg({ channel: "D0OTHER", channel_type: "im", text: "hi" })), null);
  assert.equal(classify(msg({ channel: "D0OTHER", text: "no channel_type" })), null);
  assert.equal(classify(bot({ channel: "D0OTHER", channel_type: "im", text: `<@${D}> hi` })), null);
});

test("group DM: relayed, and its threads are followed like a channel's", async () => {
  const { posted, threads, handle } = followSetup();
  await handle(env(gmsg({ ts: "1795600000.000100", text: "are you two seeing this?" })));
  assert.equal(posted.length, 1);
  assert.match(posted[0], /\(general\) · channel `C0GROUPDM1`.* · from Montique\n/);
  // Duet replies in a thread there: the thread is followed, Dot's reply is relayed as context.
  await handle(env({ type: "message", channel: GDM, channel_type: "mpim", ts: "1795600000.000200", thread_ts: "1795600000.000100", user: D, bot_id: "BDUET", bot_profile: { name: "Duet" }, text: "yes" }));
  assert.equal(threads.has(GDM, "1795600000.000100"), true);
  await handle(env(bot({ channel: GDM, channel_type: "mpim", ts: "1795600000.000300", thread_ts: "1795600000.000100", user: "U0DOT", bot_id: "BDOT", bot_profile: { name: "Dot" }, text: "me too" })));
  assert.equal(posted.length, 2);
  assert.match(posted[1], /\(thread\).* · from bot `Dot`\n/);
});

test("channel events go to the auto-joiner and are never relayed", async () => {
  const posted = [];
  const seen = [];
  const handle = makeHandler({
    comment: async (b) => (posted.push(b), "url"),
    log: quiet,
    onChannelEvent: async (e) => seen.push(e.type),
  });
  await handle(env({ type: "channel_created", channel: { id: "C0NEW", name: "new-stuff" } }));
  await handle(env({ type: "channel_unarchive", channel: "C0BACK" }));
  assert.deepEqual(seen, ["channel_created", "channel_unarchive"]);
  assert.equal(posted.length, 0);
  // A failing joiner never breaks the handler.
  const bad = makeHandler({ comment: async () => "url", log: quiet, onChannelEvent: async () => { throw new Error("boom"); } });
  assert.equal(await bad(env({ type: "channel_created", channel: { id: "C0NEW" } })), null);
});
