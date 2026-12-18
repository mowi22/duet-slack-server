// Channel-thread tools for Duet. Kept separate from server.js so they can be
// tested with a fake Slack client.
//
// Rules, enforced here in code:
// - Only channels Duet is a member of (public or private) and group DMs (mpim)
//   that include Duet. Never 1:1 DMs here (the Duet DM has its own tools).
// - Triggers: any message Montique writes, unless it @mentions someone else
//   (not Duet) and has no @here: that one is addressed to someone else.
//   kind is "mention" (@Duet), "here" (@here) or "general" (everything else).
//   Also another bot's message that explicitly @mentions Duet (kind
//   "bot-mention"; Montique allowed Duet to answer other agents' tags).
//   Other people never count, and bots only with an explicit @Duet.
// - Duet only replies inside a thread where such a trigger exists. Never at
//   the top level of a channel, never broadcast to the channel, never with
//   @here, @channel, @everyone or a user-group ping in its own text.

export const OWNER = "U0CL7D29R71"; // Montique
export const DUET_USER_FALLBACK = "U0CLQPCQBCJ";

const TRIGGER_SUBTYPES = new Set([undefined, "thread_broadcast", "file_share"]);
const BOT_SUBTYPES = new Set([undefined, "bot_message", "thread_broadcast", "file_share"]);
// @here as Slack encodes it (<!here>), or typed as a plain word: Slack doesn't
// always encode @here in thread replies, so the raw text can be literally "@here".
export const HERE_RE = /<!here(\|[^>]*)?>|(^|[^\w@.])@here\b/i;
const BROADCAST_RE = /<!(here|channel|everyone)(\|[^>]*)?>|<!subteam\^/;
const MAX_THREADS_PER_CHANNEL = 50;
const DAY = 86400;

// Accepts a Slack ts ("1732495200.000100"), unix seconds, or an ISO date.
export function toSlackTs(since) {
  if (since === undefined || since === null || since === "") return undefined;
  const s = String(since).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return s;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new Error(`Can't read "since": ${s}. Use a Slack ts or an ISO date.`);
  return (ms / 1000).toFixed(6);
}

const OTHER_PING_RE = /<@[UW][A-Z0-9]+(\|[^>]*)?>|<!subteam\^/;

// "mention", "here", "general", or undefined when the message is addressed to
// someone else (it @mentions another user, bot or group, but not Duet, and has no @here).
export function messageKind(text, duet = DUET_USER_FALLBACK) {
  const t = text || "";
  if (new RegExp(`<@${duet}(\\|[^>]*)?>`).test(t)) return "mention";
  if (HERE_RE.test(t)) return "here";
  if (OTHER_PING_RE.test(t)) return undefined;
  return "general";
}

// Conversation types the channel tools cover. Group DMs need the mpim:read scope
// (and mpim:history to read them); without it the tools keep working on channels.
export const MEMBER_TYPES = "public_channel,private_channel,mpim";
export const CHANNEL_TYPES = "public_channel,private_channel";
const isScopeError = (err) => /missing_scope|not_allowed_token_type|needs scope/.test(String(err?.message || err));

// Every conversation Duet is a member of: channels, plus group DMs when the
// app has mpim:read. Returns [{ id, name, is_mpim }]. Throws only if even
// channels can't be listed.
export async function listMemberConversations(slack, { maxPages = 10, onScopeFallback } = {}) {
  const list = async (types) => {
    const out = [];
    let cursor;
    for (let i = 0; i < maxPages; i++) {
      const d = await slack("users.conversations", { types, exclude_archived: true, limit: 200, cursor });
      out.push(...(d.channels || []));
      cursor = d.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    return out;
  };
  try {
    return await list(MEMBER_TYPES);
  } catch (err) {
    if (!isScopeError(err)) throw err;
    onScopeFallback?.(err);
    return list(CHANNEL_TYPES);
  }
}

// A readable name for a conversation: #name for a channel, "group DM" plus its
// slug for an mpim (Slack names them mpdm-a--b--c-1).
export const conversationName = (c) => (c?.is_mpim ? `group DM ${c.name || c.id}` : c?.name || c?.id);

const iso = (ts) => new Date(Number(ts) * 1000).toISOString();

export function makeChannelTools(slack, { owner = OWNER, now = () => Date.now() / 1000 } = {}) {
  let me;
  async function whoami() {
    if (!me) {
      try {
        const d = await slack("auth.test", {});
        me = { user: d.user_id || DUET_USER_FALLBACK, bot: d.bot_id };
      } catch {
        me = { user: DUET_USER_FALLBACK, bot: undefined };
      }
    }
    return me;
  }

  async function pageAll(method, params, key, maxPages = 5) {
    const out = [];
    let cursor;
    for (let i = 0; i < maxPages; i++) {
      const data = await slack(method, { ...params, cursor });
      out.push(...(data[key] || []));
      cursor = data.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    return out;
  }

  let groupDmsOff; // why group DMs aren't covered (missing scope), if they aren't
  async function memberChannels() {
    groupDmsOff = undefined;
    const chans = await listMemberConversations(slack, {
      onScopeFallback: () => (groupDmsOff = "the Duet app needs the mpim:read scope to see group DMs"),
    });
    return new Map(chans.map((c) => [c.id, conversationName(c)]));
  }

  const notMember = (channel) =>
    new Error(
      `Duet isn't a member of ${channel}. Invite it with /invite @Duet, or for a group DM, start one that includes Duet.` +
        (groupDmsOff ? ` (Group DMs aren't covered yet: ${groupDmsOff}.)` : "")
    );

  async function assertMember(channel) {
    if (!/^[CG][A-Z0-9]+$/.test(channel || "")) {
      throw new Error(
        "channel must be a channel or group DM id (C... or G...). Use read_dm / post_reply for the Duet DM."
      );
    }
    const chans = await memberChannels();
    if (!chans.has(channel)) throw notMember(channel);
    return chans.get(channel);
  }

  const isDuet = (m, who) => m.user === who.user || (who.bot && m.bot_id === who.bot);

  const isBot = (m) => Boolean(m.bot_id || m.bot_profile || m.subtype === "bot_message");
  const botLabel = (m) => m.bot_profile?.name || m.username || m.bot_id || "bot";

  function triggerKind(m, who) {
    if (isDuet(m, who)) return undefined;
    if (isBot(m)) {
      // Another agent tagging Duet. Never Duet itself, so bots can't loop.
      if (!BOT_SUBTYPES.has(m.subtype) || /^duet$/i.test(botLabel(m))) return undefined;
      return new RegExp(`<@${who.user}(\\|[^>]*)?>`).test(m.text || "") ? "bot-mention" : undefined;
    }
    if (m.user !== owner || !TRIGGER_SUBTYPES.has(m.subtype)) return undefined;
    return messageKind(m.text, who.user);
  }

  function slim(m, who) {
    return {
      ts: m.ts,
      time: iso(m.ts),
      from: isDuet(m, who)
        ? "duet"
        : m.bot_id
          ? `bot:${botLabel(m)}`
          : m.user || "unknown",
      text: m.text || "",
      thread_ts: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : undefined,
      reply_count: m.reply_count || undefined,
      files: m.files?.length ? m.files.map((f) => f.name) : undefined,
    };
  }

  async function findMentions({ since, lookback_days, channel } = {}) {
    const who = await whoami();
    const t = now();
    const oldest = Number(toSlackTs(since) ?? (t - DAY).toFixed(6));
    const lookback = Math.min(Math.max(lookback_days ?? 7, 1), 30);
    const scanFrom = Math.min(oldest, t - lookback * DAY).toFixed(6);

    let chans = await memberChannels();
    if (channel) {
      if (!chans.has(channel)) throw notMember(channel);
      chans = new Map([[channel, chans.get(channel)]]);
    }

    const hits = [];
    const seen = new Set();
    let threadsSkipped = 0;
    const unreadable = [];

    for (const [cid, cname] of chans) {
      let top;
      try {
        top = await pageAll("conversations.history", { channel: cid, oldest: scanFrom, limit: 200 }, "messages");
      } catch (err) {
        // One conversation Duet can't read (a group DM without mpim:history, say)
        // must not hide the rest.
        if (channel) throw err;
        unreadable.push({ channel: cid, name: cname, error: String(err.message).slice(0, 160) });
        continue;
      }
      const threadReplies = new Map();
      const toOpen = top
        .filter((m) => m.reply_count > 0 && Number(m.latest_reply) > oldest)
        .sort((a, b) => Number(b.latest_reply) - Number(a.latest_reply));
      threadsSkipped += Math.max(0, toOpen.length - MAX_THREADS_PER_CHANNEL);
      for (const parent of toOpen.slice(0, MAX_THREADS_PER_CHANNEL)) {
        const replies = await pageAll(
          "conversations.replies",
          { channel: cid, ts: parent.ts, oldest: oldest.toFixed(6), limit: 200 },
          "messages"
        );
        threadReplies.set(parent.ts, replies.filter((r) => r.ts !== parent.ts));
      }

      const add = (m, threadTs, inThread) => {
        const key = `${cid}:${m.ts}`;
        if (seen.has(key) || Number(m.ts) <= oldest) return;
        const kind = triggerKind(m, who);
        if (!kind) return;
        seen.add(key);
        const later = threadReplies.get(threadTs) || [];
        hits.push({
          channel: cid,
          channel_name: cname,
          ts: m.ts,
          time: iso(m.ts),
          thread_ts: threadTs,
          in_thread: inThread,
          kind,
          from: kind === "bot-mention" ? `bot:${botLabel(m)}` : undefined,
          text: m.text || "",
          files: m.files?.length ? m.files.map((f) => f.name) : undefined,
          answered: later.some((r) => isDuet(r, who) && Number(r.ts) > Number(m.ts)),
        });
      };

      for (const m of top) add(m, m.thread_ts || m.ts, false);
      for (const [pts, replies] of threadReplies) for (const r of replies) add(r, pts, true);
    }

    hits.sort((a, b) => Number(a.ts) - Number(b.ts));
    return {
      since: oldest.toFixed(6),
      checked_at: t.toFixed(6),
      channels: [...chans.values()],
      threads_skipped: threadsSkipped || undefined,
      unreadable: unreadable.length ? unreadable : undefined,
      group_dms: groupDmsOff ? `off: ${groupDmsOff}` : undefined,
      count: hits.length,
      mentions: hits,
    };
  }

  async function readThread({ channel, thread_ts, limit }) {
    const who = await whoami();
    const name = await assertMember(channel);
    const msgs = await pageAll("conversations.replies", { channel, ts: thread_ts, limit: 200 }, "messages");
    const max = limit || 200;
    const sorted = msgs.sort((a, b) => Number(a.ts) - Number(b.ts));
    return {
      channel,
      channel_name: name,
      thread_ts: sorted[0]?.thread_ts || sorted[0]?.ts || thread_ts,
      count: Math.min(sorted.length, max),
      truncated: sorted.length > max || undefined,
      // Keep the parent, then the newest replies.
      messages: (sorted.length > max ? [sorted[0], ...sorted.slice(-(max - 1))] : sorted).map((m) => slim(m, who)),
    };
  }

  async function postThreadReply({ channel, thread_ts, text }) {
    if (!thread_ts) throw new Error("thread_ts is required. Duet never posts at the top level of a channel.");
    if (BROADCAST_RE.test(text)) throw new Error("Duet's reply can't use @here, @channel, @everyone or group pings.");
    const who = await whoami();
    await assertMember(channel);
    const thread = await pageAll("conversations.replies", { channel, ts: thread_ts, limit: 200 }, "messages");
    if (!thread.length) throw new Error("Thread not found.");
    const root = thread[0];
    const rootTs = root.thread_ts || root.ts;
    if (!thread.some((m) => triggerKind(m, who))) {
      throw new Error(
        "Montique hasn't written in this thread (or only addressed someone else), and no other agent tagged Duet here, so Duet won't reply here."
      );
    }
    const data = await slack(
      "chat.postMessage",
      { channel, thread_ts: rootTs, text, reply_broadcast: false, unfurl_links: false, unfurl_media: false },
      { post: true }
    );
    return { ok: true, channel, ts: data.ts, thread_ts: rootTs };
  }

  return { findMentions, readThread, postThreadReply };
}
