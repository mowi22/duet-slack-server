// Auto-join: keeps Duet a member of every public channel in the workspace, so
// the listener hears Montique wherever he writes. Slack only sends message
// events for conversations the app is in.
//
// - On start, and every 6 hours, it lists public channels and joins the ones
//   Duet isn't in yet (conversations.join, paced to stay under rate limits).
// - A new public channel (channel_created) or an unarchived one
//   (channel_unarchive) is joined as soon as Slack announces it.
// - Needs the channels:join scope (channels:read to list). Without it, it says
//   so once on /healthz and stops trying until the next restart.
// - Private channels and group DMs can't be joined by an app: someone has to
//   /invite @Duet or start a group DM that includes Duet.
// - AUTO_JOIN=off turns it off. AUTO_JOIN_SKIP is a comma list of channel
//   names or ids never to join.

const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
const isScopeError = (err) => /missing_scope|not_allowed_token_type|needs scope/.test(String(err?.message || err));

export const joinState = { status: "off", joined: 0, last_joined: [], failed: [] };

export function makeJoiner({
  slack,
  log = console,
  skip = [],
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  paceMs = 1500,
  state = joinState,
}) {
  const skipSet = new Set(skip.map((s) => String(s).trim().replace(/^#/, "").toLowerCase()).filter(Boolean));
  const skipped = (c) => skipSet.has(String(c.id).toLowerCase()) || skipSet.has(String(c.name || "").toLowerCase());
  let blocked = false; // a missing scope: stop until restart
  let sweeping = null;
  state.status = "on";

  function blockFor(err, scope) {
    blocked = true;
    state.status = `off: the Duet app needs the ${scope} scope (${String(err.message).slice(0, 120)})`;
    log.error(`Auto-join stopped: the Duet app needs the ${scope} scope.`);
  }

  // Joins one public channel. True if Duet is in it afterwards.
  async function join(c) {
    if (blocked || !c?.id || skipped(c)) return false;
    try {
      await slack("conversations.join", { channel: c.id }, { post: true });
      state.joined++;
      state.last_joined = [c.name || c.id, ...state.last_joined].slice(0, 20);
      log.log(`Duet joined #${c.name || c.id}`);
      return true;
    } catch (err) {
      if (isScopeError(err)) blockFor(err, "channels:join");
      else {
        state.failed = [`${c.name || c.id}: ${String(err.message).slice(0, 80)}`, ...state.failed].slice(0, 20);
        log.error(`Joining #${c.name || c.id} failed:`, err.message);
      }
      return false;
    }
  }

  // Lists every public channel and joins the ones Duet isn't in. Never throws.
  async function sweep() {
    if (sweeping) return sweeping;
    sweeping = (async () => {
      let count = 0;
      try {
        let cursor;
        for (let page = 0; page < 20 && !blocked; page++) {
          let d;
          try {
            d = await slack("conversations.list", {
              types: "public_channel",
              exclude_archived: true,
              limit: 200,
              cursor,
            });
          } catch (err) {
            if (isScopeError(err)) blockFor(err, "channels:read");
            else log.error("Listing public channels failed:", err.message);
            break;
          }
          for (const c of d.channels || []) {
            if (blocked) break;
            if (c.is_member || c.is_archived || c.is_private || skipped(c)) continue;
            await sleep(paceMs);
            if (await join(c)) count++;
          }
          cursor = d.response_metadata?.next_cursor;
          if (!cursor) break;
        }
        if (!blocked) state.status = "on";
        if (count) log.log(`Auto-join: Duet joined ${count} public channel(s)`);
      } catch (err) {
        log.error("Auto-join sweep failed:", err.message);
      } finally {
        sweeping = null;
      }
      return count;
    })();
    return sweeping;
  }

  // channel_created carries the channel object; channel_unarchive only its id.
  async function onChannelEvent(event) {
    if (blocked) return false;
    if (event?.type === "channel_created") {
      const c = event.channel || {};
      if (c.is_private || c.is_mpim || c.is_im) return false;
      return join({ id: c.id, name: c.name });
    }
    if (event?.type === "channel_unarchive") {
      const id = typeof event.channel === "string" ? event.channel : event.channel?.id;
      if (!/^C[A-Z0-9]+$/.test(id || "")) return false;
      try {
        const info = await slack("conversations.info", { channel: id });
        const c = info.channel || {};
        if (c.is_private || c.is_member || c.is_mpim) return false;
        return join({ id, name: c.name });
      } catch (err) {
        log.error(`Looking up unarchived channel ${id} failed:`, err.message);
        return false;
      }
    }
    return false;
  }

  return {
    join,
    sweep,
    onChannelEvent,
    get blocked() {
      return blocked;
    },
  };
}

// Starts auto-join unless AUTO_JOIN=off. Never throws. Returns the joiner or null.
export function startAutoJoin(env = process.env, { slack, log = console, every = SWEEP_EVERY_MS } = {}) {
  if (String(env.AUTO_JOIN || "").toLowerCase() === "off") {
    joinState.status = "off (AUTO_JOIN=off)";
    log.log("AUTO_JOIN=off: Duet won't join public channels by itself.");
    return null;
  }
  if (!slack) return null;
  const joiner = makeJoiner({ slack, log, skip: String(env.AUTO_JOIN_SKIP || "").split(",") });
  joiner.sweep(); // background, never throws
  const timer = setInterval(() => {
    if (!joiner.blocked) joiner.sweep();
  }, every);
  timer.unref?.();
  return joiner;
}
