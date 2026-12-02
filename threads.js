// Threads Duet takes part in, so the listener can relay the whole conversation
// there (other bots' posts and other people's replies included), not only
// the messages that @mention Duet.
//
// A channel thread counts once Duet has posted in it or been @mentioned in it.
// Every later message in the thread keeps it alive; after ttlDays (default 7)
// with no activity it is forgotten.
//
// Durable across restarts and redeploys: on startup rebuildFromSlack() scans
// the last ttlDays of the channels Duet is in and re-marks those threads, so
// Slack itself is the record. If THREADS_FILE (or a Railway volume) is set,
// the list is also saved to disk for a faster start.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { JIRA_KEY_RE } from "./issues.js";

const DAY = 86400;

export const threadKey = (channel, threadTs) => `${channel}:${threadTs}`;

export function makeThreadTracker({
  ttlDays = 7,
  max = 1000,
  now = () => Date.now() / 1000,
  file,
  log = console,
} = {}) {
  const ttl = ttlDays * DAY;
  const active = new Map(); // key -> last activity (unix seconds)
  let saveTimer;

  function prune(t = now()) {
    for (const [k, last] of active) if (t - last > ttl) active.delete(k);
    while (active.size > max) {
      // Drop the least recently active.
      let oldestKey;
      let oldest = Infinity;
      for (const [k, last] of active) if (last < oldest) ((oldest = last), (oldestKey = k));
      active.delete(oldestKey);
    }
  }

  function save() {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      try {
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(active)));
        renameSync(tmp, file);
      } catch (err) {
        log.error("Saving followed threads failed:", err.message);
      }
    }, 1000);
    saveTimer.unref?.();
  }

  function load() {
    if (!file) return 0;
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      for (const [k, last] of Object.entries(data)) {
        if (/^[CG][A-Z0-9]+:\d+(\.\d+)?$/.test(k) && Number.isFinite(last)) {
          active.set(k, Math.max(active.get(k) || 0, last));
        }
      }
      prune();
      return active.size;
    } catch (err) {
      if (err.code !== "ENOENT") log.error("Loading followed threads failed:", err.message);
      return 0;
    }
  }

  const valid = (channel, threadTs) => /^[CG][A-Z0-9]+$/.test(channel || "") && /^\d+(\.\d+)?$/.test(threadTs || "");

  return {
    // Start (or keep) following a thread.
    follow(channel, threadTs, at = now()) {
      if (!valid(channel, threadTs)) return false;
      const k = threadKey(channel, threadTs);
      const t = Number(at) || now();
      if (now() - t > ttl) return false;
      active.set(k, Math.max(active.get(k) || 0, t));
      prune();
      save();
      return true;
    },
    // True if the thread is followed and still fresh. Bumps its activity.
    touch(channel, threadTs, at = now()) {
      const k = threadKey(channel, threadTs);
      const last = active.get(k);
      if (last === undefined) return false;
      if (now() - last > ttl) {
        active.delete(k);
        save();
        return false;
      }
      active.set(k, Math.max(last, Number(at) || now()));
      save();
      return true;
    },
    has(channel, threadTs) {
      const last = active.get(threadKey(channel, threadTs));
      return last !== undefined && now() - last <= ttl;
    },
    load,
    prune,
    get size() {
      return active.size;
    },
    keys: () => [...active.keys()],
  };
}

// Where to keep the list on disk, if anywhere.
export function threadsFile(env = process.env) {
  if (env.THREADS_FILE) return env.THREADS_FILE;
  if (env.RAILWAY_VOLUME_MOUNT_PATH) return join(env.RAILWAY_VOLUME_MOUNT_PATH, "followed-threads.json");
  return undefined;
}

// Re-marks the threads Duet posted in or was @mentioned in, and the threads whose
// root names a Jira key, during the last
// ttlDays, from Slack's own history. Paced so it stays under Slack's rate limits.
// Never throws; returns how many threads it found.
export async function rebuildFromSlack({
  slack,
  tracker,
  ttlDays = 7,
  now = () => Date.now() / 1000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  paceMs = 1200,
  maxThreadsPerChannel = 40,
  log = console,
}) {
  let found = 0;
  try {
    const me = await slack("auth.test", {});
    const duet = me.user_id;
    const duetBot = me.bot_id;
    if (!duet) throw new Error("auth.test gave no user id");
    const mentionRe = new RegExp(`<@${duet}(\\|[^>]*)?>`);
    const isDuet = (m) => m.user === duet || (duetBot && m.bot_id === duetBot);
    const oldest = (now() - ttlDays * DAY).toFixed(6);

    const chans = [];
    let cursor;
    for (let i = 0; i < 10; i++) {
      const d = await slack("users.conversations", {
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        cursor,
      });
      chans.push(...(d.channels || []).map((c) => c.id));
      cursor = d.response_metadata?.next_cursor;
      if (!cursor) break;
    }

    const mark = (channel, threadTs, last) => {
      if (tracker.follow(channel, threadTs, last)) found++;
    };

    for (const channel of chans) {
      await sleep(paceMs);
      try {
        const top = [];
        let c;
        for (let i = 0; i < 5; i++) {
          const d = await slack("conversations.history", { channel, oldest, limit: 200, cursor: c });
          top.push(...(d.messages || []));
          c = d.response_metadata?.next_cursor;
          if (!c) break;
          await sleep(paceMs);
        }
        const toOpen = [];
        for (const m of top) {
          const last = Number(m.latest_reply || m.ts);
          // A top-level message by Duet, tagging Duet or naming a Jira key (RS-189)
          // starts a thread under it.
          if (isDuet(m) || mentionRe.test(m.text || "") || JIRA_KEY_RE.test(m.text || "")) {
            mark(channel, m.ts, last);
            continue;
          }
          if (!(m.reply_count > 0) || Number(m.latest_reply) < Number(oldest)) continue;
          // reply_users lists who replied: if Duet is there, no need to open it.
          if ((m.reply_users || []).includes(duet)) mark(channel, m.ts, last);
          else toOpen.push(m);
        }
        toOpen.sort((a, b) => Number(b.latest_reply) - Number(a.latest_reply));
        for (const parent of toOpen.slice(0, maxThreadsPerChannel)) {
          await sleep(paceMs);
          const d = await slack("conversations.replies", { channel, ts: parent.ts, oldest, limit: 200 });
          if ((d.messages || []).some((r) => isDuet(r) || mentionRe.test(r.text || ""))) {
            mark(channel, parent.ts, Number(parent.latest_reply || parent.ts));
          }
        }
      } catch (err) {
        log.error(`Rebuilding followed threads in ${channel} failed:`, err.message); // carry on with the rest
      }
    }
    log.log(`Following ${tracker.size} Duet threads (${found} found in the last ${ttlDays} days of Slack)`);
  } catch (err) {
    log.error("Rebuilding followed threads from Slack failed:", err.message);
  }
  return found;
}
