import { test } from "node:test";
import assert from "node:assert/strict";
import { makeJoiner, startAutoJoin } from "../join.js";

const quiet = { log() {}, error() {}, warn() {} };
const nosleep = async () => {};
const freshState = () => ({ status: "off", joined: 0, last_joined: [], failed: [] });

function fake({ channels = [], joinError, listError, info = {} } = {}) {
  const joined = [];
  const slack = async (method, p) => {
    if (method === "conversations.list") {
      if (listError) throw new Error(listError);
      return { ok: true, channels };
    }
    if (method === "conversations.join") {
      if (joinError) throw new Error(joinError);
      joined.push(p.channel);
      return { ok: true };
    }
    if (method === "conversations.info") return { ok: true, channel: info[p.channel] || {} };
    throw new Error("unexpected " + method);
  };
  return { slack, joined };
}

test("sweep joins public channels Duet isn't in, and skips members, archived, private and skip-listed ones", async () => {
  const { slack, joined } = fake({
    channels: [
      { id: "C1", name: "coffee", is_member: true },
      { id: "C2", name: "accounting" },
      { id: "C3", name: "home" },
      { id: "C4", name: "old", is_archived: true },
      { id: "C5", name: "secret", is_private: true },
      { id: "C6", name: "comp-analysis" },
    ],
  });
  const state = freshState();
  const j = makeJoiner({ slack, log: quiet, sleep: nosleep, skip: ["#home", " "], state });
  assert.equal(await j.sweep(), 2);
  assert.deepEqual(joined, ["C2", "C6"]);
  assert.equal(state.joined, 2);
  assert.deepEqual(state.last_joined, ["comp-analysis", "accounting"]);
  assert.equal(state.status, "on");
});

test("a missing channels:join scope stops the joiner and says so", async () => {
  const { slack, joined } = fake({
    channels: [{ id: "C2", name: "a" }, { id: "C3", name: "b" }],
    joinError: "Slack conversations.join failed: missing_scope (needs scope: channels:join)",
  });
  const state = freshState();
  const j = makeJoiner({ slack, log: quiet, sleep: nosleep, state });
  assert.equal(await j.sweep(), 0);
  assert.equal(j.blocked, true);
  assert.match(state.status, /channels:join/);
  assert.equal(await j.onChannelEvent({ type: "channel_created", channel: { id: "C9", name: "new" } }), false);
  assert.deepEqual(joined, []);
});

test("other join errors are recorded and the sweep carries on", async () => {
  let n = 0;
  const joined = [];
  const slack = async (method, p) => {
    if (method === "conversations.list") return { ok: true, channels: [{ id: "C2", name: "a" }, { id: "C3", name: "b" }] };
    if (method === "conversations.join") {
      if (n++ === 0) throw new Error("Slack conversations.join failed: ratelimited");
      joined.push(p.channel);
      return { ok: true };
    }
  };
  const state = freshState();
  const j = makeJoiner({ slack, log: quiet, sleep: nosleep, state });
  assert.equal(await j.sweep(), 1);
  assert.deepEqual(joined, ["C3"]);
  assert.match(state.failed[0], /^a: .*ratelimited/);
});

test("a listing failure never throws", async () => {
  const { slack } = fake({ listError: "Slack conversations.list failed: fatal_error" });
  const j = makeJoiner({ slack, log: quiet, sleep: nosleep, state: freshState() });
  assert.equal(await j.sweep(), 0);
  assert.equal(j.blocked, false);
});

test("new and unarchived public channels are joined; private ones aren't", async () => {
  const { slack, joined } = fake({
    info: { C8: { id: "C8", name: "back" }, C7: { id: "C7", name: "p", is_private: true }, C6: { id: "C6", is_member: true } },
  });
  const j = makeJoiner({ slack, log: quiet, sleep: nosleep, skip: ["skip-me"], state: freshState() });
  assert.equal(await j.onChannelEvent({ type: "channel_created", channel: { id: "C9", name: "new" } }), true);
  assert.equal(await j.onChannelEvent({ type: "channel_created", channel: { id: "C10", name: "skip-me" } }), false);
  assert.equal(await j.onChannelEvent({ type: "channel_created", channel: { id: "G1", is_private: true } }), false);
  assert.equal(await j.onChannelEvent({ type: "channel_unarchive", channel: "C8" }), true);
  assert.equal(await j.onChannelEvent({ type: "channel_unarchive", channel: "C7" }), false);
  assert.equal(await j.onChannelEvent({ type: "channel_unarchive", channel: "C6" }), false);
  assert.equal(await j.onChannelEvent({ type: "channel_unarchive", channel: "D0X" }), false);
  assert.deepEqual(joined, ["C9", "C8"]);
});

test("startAutoJoin: AUTO_JOIN=off, no slack, and on", async () => {
  assert.equal(startAutoJoin({ AUTO_JOIN: "off" }, { slack: async () => ({}), log: quiet }), null);
  assert.equal(startAutoJoin({}, { log: quiet }), null);
  const { slack } = fake({ channels: [] });
  const j = startAutoJoin({}, { slack, log: quiet });
  assert.ok(j);
  await j.sweep();
});
