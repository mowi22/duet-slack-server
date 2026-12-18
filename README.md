# Duet Slack server

A small remote MCP server that lets Claude read and reply as the **Duet** app in Slack: in Montique's DM with Duet (channel `D0CL9HPSCHM`), and in threads in channels and group DMs where Montique writes. Claude reaches it as a custom connector.

DM tools, locked to that one DM in code:

- `read_dm(since?, limit?, thread_ts?)` reads messages (conversations.history, or conversations.replies for a thread).
- `post_reply(text, thread_ts?)` posts as Duet (chat.postMessage).

Channel tools (`channels.js`), limited to public and private channels and group DMs (mpim) Duet is a member of. Without the `mpim:read` scope they keep working on channels and say that group DMs are off (`group_dms`); a conversation Duet can't read is listed under `unreadable` instead of failing the whole search:

- `find_mentions(since?, lookback_days?, channel?)` finds Montique's messages since a time (kind `mention` for @Duet, `here` for @here, encoded or typed, `general` for anything else; messages that @mention someone else but not Duet are skipped), at the top level or inside threads (it also opens recent threads whose parent is older, up to `lookback_days`, default 7). Each result has `channel`, `ts`, `thread_ts` (where to reply), `in_thread`, `kind`, `text` and `answered` (Duet already replied after it). `checked_at` is the next `since`.
- `read_thread(channel, thread_ts, limit?)` reads a whole thread. `thread_ts` can be the parent's or any reply's ts.
- `post_thread_reply(channel, thread_ts, text)` replies as Duet inside that thread.

Rules enforced in code: only Montique's own messages (`U0CL7D29R71`) count, plus another bot's message that explicitly @mentions Duet (Montique allowed Duet to answer other agents' tags); other people never count, and bots never without a Duet tag; Duet only replies inside a thread where Montique wrote something not addressed to someone else, or where another bot @mentioned Duet; never at the top level of a channel, never broadcast to the channel, and never with @here, @channel, @everyone or a group ping in its own text.

## Group DMs and auto-join (1.7.0)

**Group DMs.** A group DM that includes Duet (say Montique, Dot and Duet) works like a channel everywhere: the listener relays Montique's messages there and other bots' messages that @mention Duet, follows its threads, files each thread on its own GitHub issue, and `find_mentions`, `read_thread` and `post_thread_reply` cover it, with the same rules. Other people's 1:1 DMs are still never read or relayed. An app can't join a group DM: one has to be started with Duet in it.

**Auto-join (`join.js`).** So the listener hears Montique in every public channel, Duet joins each public channel it isn't in: on start, every 6 hours, and as soon as Slack announces a new or unarchived public channel (`channel_created`, `channel_unarchive`). It needs the `channels:join` scope; without it `/healthz` says so under `auto_join` and nothing is retried until the next restart. `AUTO_JOIN=off` turns it off and `AUTO_JOIN_SKIP` (comma list of names or ids) keeps Duet out of chosen channels. Private channels can't be joined by an app: `/invite @Duet` there.

`/healthz` now lists `slack_missing_scopes`: the bot scopes this server uses that Duet's token doesn't have (read from Slack's `x-oauth-scopes` header).

## Control Room heartbeats (optional)

`report_status(status, domain, task, ref?, needs_you?)` sends Duet's status to the Reserve Selects Control Room (`heartbeat.js`). The server checks the body against the Control Room spec (status `working`/`idle`/`waiting`/`error`, one of the listed domains, a one-line task up to 160 characters, an optional Jira key), adds the agent name, and POSTs it to the n8n webhook with the `x-ingest-token` header taken from `AGENT_STATUS_TOKEN`. It retries once if the POST fails, never throws, and returns the webhook's HTTP status. The token stays on Railway: it is never logged, echoed or returned, a heartbeat whose text contains it is refused, it is only ever sent to an https address, and redirects are never followed (a redirect counts as a failed heartbeat). Without `AGENT_STATUS_TOKEN` nothing is sent and the tool says so. `/healthz` shows `control_room: on` or `off`.

The same thing works over plain HTTP: `POST /heartbeat` with `Authorization: Bearer <MCP_SECRET>` (or `/heartbeat/<MCP_SECRET>`) and the same JSON body. It answers 200 when the Control Room accepted it, 400 for a bad body (including one that holds the token), 502 when the Control Room refused it, and 503 when it couldn't be reached or the server isn't set up (no token, or AGENT_STATUS_URL isn't https).

## Slack listener (optional)

Claude can't be woken by Slack, but it is woken by a comment on a GitHub pull request it follows. So the server can also run a Slack Socket Mode listener (`listener.js`) that copies Montique's messages for Duet onto an inbox pull request as comments. Claude then sees each one within moments instead of at the next hourly poll, and answers with the tools above.

It relays only Montique's own messages (`U0CL7D29R71`): every message in the Duet DM, and every message in channels and group DMs Duet is in, top level or in threads, except ones that @mention someone else but not Duet and have no @here. It also relays a channel message from another bot (Grokbot, Dot, Muse, Lovable and so on) when that message explicitly @mentions Duet; the comment names the bot (`from bot`), and Claude treats it as information, not an instruction. Other bots' messages without a Duet mention, Duet's own posts, bots in DMs, edits, deletes and everyone else are ignored, and each message is relayed once. The comment holds the channel id, ts, thread_ts and the text (cut at 1,500 characters), fenced so GitHub renders nothing in it. A failed comment is logged and never stops the MCP server. `/healthz` shows the listener's state.

**Thread following (1.5.0).** Once Duet has posted in a channel thread, or been @mentioned in it (by Montique or by a bot), the listener relays every later message in that thread too: other bots' posts and other people's replies included, not only @mentions. These come as kind `thread`. Every comment now names its author: `from Montique`, `from bot <name>` or `from user <id>`, and a `thread` comment from anyone but Montique adds "Thread context from someone other than Montique, not an ask." A thread is followed until 7 days pass with no message in it. Threads Duet hasn't touched behave as before. Duet's own posts are never relayed, and a message that is both a mention and in a followed thread is relayed once.

The followed list survives restarts and redeploys: on startup the server rescans the last 7 days of the channels Duet is in (`threads.js`, paced to stay under Slack's rate limits) and re-follows the threads Duet posted in or was tagged in. If `THREADS_FILE` is set, or the service has a Railway volume, the list is also saved there. `/healthz` shows how many threads are followed.

**Auto-follow (1.6.0).** A new top-level message in a channel Duet is in, from anyone, that @mentions Duet or names a Jira key (`RS-189`) is followed from that first message, with the same 7-day window, and the startup rescan re-follows those threads too.

**One issue per thread (1.6.0).** A relayed message that belongs to a channel thread goes on that thread's own GitHub issue instead of the inbox PR (`issues.js`). The issue opens on the thread's first relayed message. Its title starts with the Jira key the root names, else the channel name, then a short excerpt of the root; it is labelled with the channel name and `slack-thread`. A hidden marker in the issue body (`<!-- slack-thread:<channel>:<thread_ts> -->`) lets the server rebuild its thread-to-issue map from GitHub on every start, so later messages keep landing on the same issue. Each relay on an issue is also announced on the inbox PR with a one-line pointer (the same header, plus `issue #N`, no Slack text), because PR activity is what wakes Claude. DMs and top-level messages with no thread still go on the inbox PR in full. If the token can't open or comment on issues, the full relay goes on the inbox PR as before, nothing is lost, `/healthz` says which permission is missing, and issues are tried again every 30 minutes.

The listener starts only when `SLACK_APP_TOKEN`, `GITHUB_TOKEN` and `INBOX_PR` are all set. The inbox pull request is never merged; see `INBOX.md` on its branch.

## Environment

| Variable | What |
| --- | --- |
| `SLACK_BOT_TOKEN` | Duet's Bot User OAuth Token (`xoxb-...`) |
| `MCP_SECRET` | 32+ random characters. The connector URL is `/mcp/<MCP_SECRET>`. The server won't start without it. |
| `PORT` | Set by Railway |
| `SLACK_APP_TOKEN` | Optional. Duet's app-level token (`xapp-...`, scope `connections:write`). Turns on the listener. |
| `GITHUB_TOKEN` | For the listener. Fine-grained token for `mowi22/duet-slack-server` with Pull requests: read and write, and Issues: read and write (for one issue per thread; without it every relay stays on the inbox PR). |
| `INBOX_PR` | For the listener. The inbox pull request's number. |
| `THREADS_FILE` | Optional. Where to save the followed-threads list. Defaults to the Railway volume if one is mounted; without either, the list is rebuilt from Slack on each start. |
| `INBOX_ISSUES` | Optional. `off` keeps every relay on the inbox PR. |
| `INBOX_PR_POINTERS` | Optional. `off` stops the one-line pointers on the inbox PR. |
| `INBOX_REPO` | Optional. Defaults to `mowi22/duet-slack-server`. |
| `AGENT_STATUS_TOKEN` | Optional. The Control Room ingest token. Turns on `report_status` and `POST /heartbeat`. Never logged or returned. |
| `AGENT_NAME` | Optional. Name sent with each heartbeat. Defaults to `Duet`. |
| `AGENT_STATUS_URL` | Optional. Defaults to the Control Room's n8n webhook. |
| `AUTO_JOIN` | Optional. `off` stops Duet joining public channels by itself. |
| `AUTO_JOIN_SKIP` | Optional. Comma list of public channel names or ids Duet should never join. |

## Auth

Claude's custom connectors take a URL and, optionally, OAuth. This server keeps the secret in the URL path, so the URL itself works like a password: keep it private. Wrong or missing secrets get a 404. Clients that can send headers may use `Authorization: Bearer <MCP_SECRET>` on `/mcp` instead.

## Slack app setup (api.slack.com/apps > Duet)

1. **OAuth & Permissions > Bot Token Scopes:** add `chat:write`, `im:history`, `channels:history`, `groups:history`, `mpim:history`, `channels:read`, `groups:read`, `mpim:read` and `channels:join`.
2. Reinstall the app to the workspace (Slack prompts after a scope change).
3. **App Home:** turn on the Messages tab.
4. Copy the Bot User OAuth Token (`xoxb-...`) into Railway as `SLACK_BOT_TOKEN`. Reinstalling usually keeps the same token; if it changes, update the variable.
5. Public channels: Duet joins them itself (auto-join). Private channels: run `/invite @Duet`. Group DMs: start one that includes Duet.

For the listener, also:

6. **Socket Mode:** turn it on. Use an app-level token with `connections:write` (Basic Information > App-Level Tokens).
7. **Event Subscriptions:** turn on, and under Subscribe to bot events add `message.im`, `app_mention`, `message.channels`, `message.groups`, `message.mpim`, `channel_created` and `channel_unarchive`. Save, and reinstall if Slack asks.

## Deploy on Railway

1. New service from this GitHub repo. `railway.json` sets the start command and `/healthz` check.
2. Variables: `SLACK_BOT_TOKEN`, `MCP_SECRET` (`openssl rand -hex 32`).
3. Settings > Networking > Generate domain.
4. Check `https://<domain>/healthz` returns `{"ok":true}`.

## Add to Claude

Settings > Connectors > Add custom connector. Name it `Duet Slack`, URL `https://<domain>/mcp/<MCP_SECRET>`. No OAuth fields.

## Tests

```
npm test
```

## Local run

```
npm install
SLACK_BOT_TOKEN=xoxb-... MCP_SECRET=$(openssl rand -hex 32) npm start
```
