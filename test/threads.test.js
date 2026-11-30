import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeThreadTracker, threadsFile, rebuildFromSlack } from "../threads.js";

const DAY = 86400;
const quiet = { log() {}, warn() {}, error() {} };

test("tracker: follows, bumps and forgets a thread after 7 quiet days", () => {
  let t = 1_800_000_000;
  const tr = makeThreadTracker({ now: () => t });
  assert.equal(tr.touch("C1", "1.1"), false); // not followed yet
  assert.equal(tr.follow("C1", "1.1", t), true);
  assert.equal(tr.has("C1", "1.1"), true);
  t += 6 * DAY;
  assert.equal(tr.touch("C1", "1.1", t), true); // activity resets the clock
  t += 6 * DAY;
  assert.equal(tr.has("C1", "1.1"), true);
  t += 2 * DAY;
  assert.equal(tr.has("C1", "1.1"), false);
  assert.equal(tr.touch("C1", "1.1", t), false);
  assert.equal(tr.size, 0);
});

test("tracker: ignores DMs, bad ids and activity older than the window", () => {
  const t = 1_800_000_000;
  const tr = makeThreadTracker({ now: () => t });
  assert.equal(tr.follow("D0CL9HPSCHM", "1.1"), false);
  assert.equal(tr.follow("C1", "not-a-ts"), false);
  assert.equal(tr.follow("C1", "1.1", t - 8 * DAY), false);
  assert.equal(tr.follow("G1", "1.1", t), true);
});

test("tracker: keeps at most max threads, dropping the least recent", () => {
  let t = 1_800_000_000;
  const tr = makeThreadTracker({ now: () => t, max: 2 });
  tr.follow("C1", "1.1", t - 3);
  tr.follow("C1", "1.2", t - 2);
  tr.follow("C1", "1.3", t - 1);
  assert.equal(tr.size, 2);
  assert.equal(tr.has("C1", "1.1"), false);
  assert.equal(tr.has("C1", "1.3"), true);
});

test("tracker: saves to and loads from a file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-"));
  const file = join(dir, "sub", "followed.json");
  const t = 1_800_000_000;
  const a = makeThreadTracker({ now: () => t, file, log: quiet });
  a.follow("C1", "1.1", t);
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { "C1:1.1": t });
  const b = makeThreadTracker({ now: () => t, file, log: quiet });
  assert.equal(b.load(), 1);
  assert.equal(b.has("C1", "1.1"), true);
  writeFileSync(file, "{nope");
  assert.equal(makeThreadTracker({ now: () => t, file, log: quiet }).load(), 0);
  assert.equal(makeThreadTracker({ now: () => t, file: join(dir, "missing.json"), log: quiet }).load(), 0);
});

test("threadsFile: THREADS_FILE, then a Railway volume, else none", () => {
  assert.equal(threadsFile({ THREADS_FILE: "/x.json" }), "/x.json");
  assert.equal(threadsFile({ RAILWAY_VOLUME_MOUNT_PATH: "/data" }), "/data/followed-threads.json");
  assert.equal(threadsFile({}), undefined);
});

test("rebuildFromSlack: re-follows threads Duet posted in or was tagged in", async () => {
  const now = 1_800_000_000;
  const D = "U0CLQPCQBCJ";
  const recent = (s) => String(now - s);
  const calls = [];
  const slack = async (method, params) => {
    calls.push(method);
    if (method === "auth.test") return { user_id: D, bot_id: "BDUET" };
    if (method === "users.conversations") return { channels: [{ id: "C1" }, { id: "C2" }] };
    if (method === "conversations.history" && params.channel === "C2") throw new Error("not_in_channel");
    if (method === "conversations.history")
      return {
        messages: [
          { ts: recent(100), text: `<@${D}> top-level tag` }, // tagged at top level
          { ts: recent(200), bot_id: "BDUET", text: "Duet started this" }, // Duet's own post
          { ts: recent(300), text: "parent", reply_count: 2, latest_reply: recent(50), reply_users: [D] },
          { ts: recent(400), text: "parent", reply_count: 2, latest_reply: recent(60), reply_users: ["U0DOT"] },
          { ts: recent(500), text: "parent", reply_count: 1, latest_reply: recent(70), reply_users: ["U0DOT"] },
          { ts: recent(600), text: "no replies" },
        ],
      };
    if (method === "conversations.replies") {
      if (params.ts === recent(400)) return { messages: [{ ts: params.ts }, { ts: recent(65), text: `hey <@${D}|Duet>` }] };
      return { messages: [{ ts: params.ts }, { ts: recent(70), text: "nothing for Duet" }] };
    }
    throw new Error(`unexpected ${method}`);
  };
  const tracker = makeThreadTracker({ now: () => now });
  const found = await rebuildFromSlack({ slack, tracker, now: () => now, sleep: async () => {}, log: quiet });
  assert.equal(found, 4);
  for (const ts of [100, 200, 300, 400]) assert.equal(tracker.has("C1", recent(ts)), true, `thread ${ts}`);
  assert.equal(tracker.has("C1", recent(500)), false);
  assert.equal(tracker.has("C1", recent(600)), false);
  assert.equal(calls.filter((c) => c === "conversations.replies").length, 2); // reply_users spared one open
});

test("rebuildFromSlack: never throws", async () => {
  const tracker = makeThreadTracker();
  const found = await rebuildFromSlack({
    slack: async () => {
      throw new Error("invalid_auth");
    },
    tracker,
    sleep: async () => {},
    log: quiet,
  });
  assert.equal(found, 0);
});
