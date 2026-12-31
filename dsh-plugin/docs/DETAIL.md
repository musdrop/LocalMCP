# Gemini Web Native For DSH

Use Gemini Web inside DeepSeek Harness (DSH) and continue the same chat in your browser. Sync and image uploads use local Chrome DevTools Protocol (CDP). **Before sending from DSH, authorize the Gemini connector** (default `@LocalMCP`). If the plugin cannot select it, it will not submit the message.

## Getting Started

1. After enabling the plugin, the activation card lets you launch the dedicated browser right away — or open **Plugins → Gemini Web Native For DSH** (or the compact **Gemini Web** card in **Settings → Models**) and click **Launch browser**. Sign in to Google / Gemini in the isolated Chrome window.
2. Click **Refresh models**. The available web models appear in the DSH selector. **Web current** marks the last verified web model and its reasoning level when known.
3. Set up the connector as described below, then pick a Gemini Web model and send a message. The plugin binds the session 1:1 to a web chat, applies the session's DSH tool permissions, and streams responses back into DSH.
4. Click the Gemini sparkle in the conversation header to open the dock. Click anywhere on the summary to expand or collapse details. The arrow shows the current state. Buttons such as **Open chat** perform their own actions. Click **×** to hide the dock. Errors and alerts that need your attention still appear.

A blank Gemini Web session can prompt you to launch Chrome, sign in or set up the connector. Expand the dock to sync replies, resolve conflicts or open **Settings ↗**.

The plugin detail header also displays a live status badge (`Connected · N models`, `Sign in required`, `Generating`, or `Disconnected`).

## Choosing a reasoning level

Choose a specific Gemini Web model in the composer or via `/model`. Some models reveal their thinking levels only after selection. The plugin switches the model in the idle bound tab and checks the available levels. For an unbound session, it checks a temporary blank background tab, then closes it without sending a message.

The first message waits for the model menu in this session’s new tab. If the menu times out and the plugin confirms nothing was sent, wait for the page to load and retry in the same session. For five minutes, the plugin can reuse the same blank page if it is unchanged and has no draft. **Refresh models** updates the list of available models.

Each model can offer a different subset of **Low**, **Medium**, and **High**, or no levels at all. **Default** keeps the tab’s level. **Gemini Web (follow web)** keeps both its model and level. If the page is busy or has a draft, click **Refresh models** once it’s idle. The composer warns you when a choice becomes unavailable. The plugin checks again before sending and stops if it cannot confirm an explicit choice.

When the model and reasoning level match, the dock shows them once under **Model at last check**. If they differ or need verification, it shows **DSH selection** and **Web current (last read)** separately. Refresh checks the bound tab first. If it is busy or has a draft, another idle tab on the same account can supply the model list. The session’s checkmark always comes from its own tab. It shows **Unverified** when the selection is unknown. If the model stops offering levels, choose **Follow web** and switch back to clear the saved level.

## Continuing on Both Sides

DSH sends recent unsynced context with your next message. If you continue chatting on Gemini Web, wait for the reply to finish and select **Sync web chat** or run `/gemini cdp sync`. The plugin checks when you return to a bound session and every 15 seconds by default for open, active sessions. Background checks never launch Chrome, open new tabs or switch tabs. You can work with another model while Chrome is offline.

**Ordinary queued messages** can resume after sync. When a check finds new web turns before sending, DSH keeps the original message and attachment IDs. The session must be idle, the original message must still be first, and the provider and chat binding must match. These checks also apply after a reload. A manual sync can resume the first message too.

**Retries awaiting review** stay above the composer when the tab stops responding or the model cannot be verified. Restoring the page, rechecking, syncing, refreshing models or reloading the plugin leaves them paused. Keep only the message you want to send. Check its text, attachments and model, then select **Check and send this one** or **Resume queue**. You can also remove all of them. Resolve these retries before unbinding or switching chats.

When you switch back to Gemini, the plugin reserves room for the latest conversation summary and marks excerpts from long replies. Long system instructions and runtime notices can continue in later requests. If your current message still exceeds the limit, the plugin asks you to shorten it.

When system instructions have named sections and the previous delivery is confirmed, switching models can send just the new or changed sections and identify any retired ones. If a fork removes chat history or the comparison is unreliable, the plugin sends the full instructions again. A new notice in a previously delivered exchange travels on its own. Long instructions can span up to four sends per version. The plugin saves progress when your message leaves too little room to continue.

The dock shows alerts even when collapsed. **Recheck and send** and **Confirm and send** appear only for ordinary queued messages.

- **Tab unresponsive** (`tab_unresponsive`). Send once. The plugin tries to wake the original tab in the background and may bring it to the front once. A single new message can proceed after the account, chat, history and draft checks pass. If the tab still doesn't respond, select **Open chat**, wait for the page to load, then select **Recheck**.
- **Model unverified** (`model_unverified`). The plugin keeps your model and reasoning level. Open the chat and make sure it has finished loading and has no draft. Select **Refresh models**, then **Recheck**.
- **Diverged**. Select **Open web** to compare the two sides. Choose **Append web fork** to keep unsynced DSH context and append the web additions, or **New binding** to start a new chat.
- **Review needed** (`history_edited`) shows how many differences were found. Use **Compare on web** to inspect, then **Confirm update** to keep the original DSH history and continue.
- **Delivery unknown / Interrupted** (`delivery_unknown` / `interrupted`). Prefer **Recover reply** when available. When a URL exists, check the web chat. When the first message has no confirmed URL, click **Open browser** to inspect recent chats. Bound interrupted sessions also offer **Recheck**. Verify first, then choose **Checked, unlock** or **New binding**. Unlocking or starting a new binding does not resend the message or resume queued input.
- **Check previous question** (`delivery_unmatched`). Select **Check web chat** to inspect the last question, then **Recheck**. If the question appeared only briefly, automatic checks can resolve it a minute after unlocking. The previous question won't be resent automatically. If it stays unmatched, keep this session and start another.
- **Gemini Web is replying** (`web_busy`). Wait for the reply to finish, then select **Recheck**.
- **Incomplete / Unavailable**. For gaps, partial replies or out-of-order history, select **Open web**, load the missing turns and recheck. If Chrome is offline, select **Launch browser**. If prompted, select **Sign in to Gemini**.
- **Web draft blocking** (`draft`). Resolve any unsent text or attachments and finish or cancel edits to earlier questions, then select **Recheck**.

The plugin checks the selected connector before uploading any files. It sends the prompt only when the full batch is ready. If delivery is unclear, check the chat before unlocking. A new URL alone cannot confirm delivery. A visible stop or failure notice closes the affected turn, so later replies can still sync.

Sync V2 **does not auto-repair legacy reordering or missing history gaps** and **does not auto-resend** uncertain deliveries; it stops in a guarded state for manual verification. See [SYNC-V2.md](SYNC-V2.md).

Images pasted in DSH upload with your message. `read_image` first returns metadata and queue status. After tool calls finish, the plugin verifies the original question and waits for about two seconds of idle time with no draft. It can then upload the queued images and their paths even if Gemini adds no new text. Check that the images are appropriate for the signed-in Google account.

If a follow-up fails, check the web chat first. **Attach on next send** includes the pending images or inputs once with your next message to that chat. You can also choose **Cancel attach** or **Discard**. Attaching is disabled while delivery remains unverified. The list lives in memory until the session is released, the chat is unbound or the plugin reloads.

## Set up the Gemini connector

Copy the loopback MCP URL and Bearer token from **Plugins → Gemini Web Native For DSH**. This Streamable HTTP MCP server forwards session tool calls only (not chat history), listens on `http://127.0.0.1:19876/mcp` by default, and identifies itself as `LocalMCP`.

1. Configure the bridge URL and token on a trusted gateway. **LocalMCP** supports a main route (`/mcp`) or a separate slot such as `/r/dsh/mcp`. Publish only the authenticated HTTPS gateway endpoint. Keep the bridge, admin panel, Chrome debug port and upstream token private.
2. Add the public HTTPS URL in **Gemini Connectors** using the exact name **`LocalMCP`** and complete authorization.
3. Ask Gemini to inspect your workspace. Tool calls inherit the target session's directory and DSH permission settings; active Gemini Web conversations echo calls and results live via native DSH tool cards.

**Tool exposure automatically follows the web chat binding** — there is no manual attach, remove, rename, or default-target control. Sending the first message with a Gemini Web model binds the session to a web chat and makes its tools available automatically; switching to a native or other model does not detach them, and Gemini Web can keep chatting and calling this session's tools directly from the web. Entering the bound DSH session again also quietly checks for and pulls web-only conversation updates in the background (diverged or busy sessions are left for explicit action). The **Sessions** tab and Plugin Settings show a read-only view of the active bound sessions (most recent up to 5), short IDs, directories, recent calls, and the dormant session count.

The plugin re-attaches `@LocalMCP` to **every new message from DSH**. The value after `~lmcp~` in `<dsh-bind>` changes with each submission. This lets the bridge match tool calls to the right question during an interruption and reject late requests that carry an old value. The DSH session ID and web chat binding stay the same.

The plugin remembers the last connector check for each browser configuration, Gemini account slot and connector name. Once a chat is bound, the dock hides the initial setup reminder. Failed checks still appear. If the connector drops when typing directly in Gemini Web, mention `@LocalMCP` manually.

**Upgrading from an older prompt format**. The plugin recognizes only version 3 tags. Before upgrading, verify outstanding deliveries, resolve queued retries and sync any web turns you want to keep in DSH. Run `/gemini unbind` only for chats using the old format. Your next send starts a new web chat with as much recent context as fits. Both sides keep their existing history.

- **Active**: a bound session with activity (DSH usage, a Gemini Web turn, or a web-side tool call) within the last 24 hours. When several sessions are active, calls must pass `dsh_session` (alias, short ID, or full session ID); an omitted `dsh_session` is rejected with the active candidates instead of silently picking a default.
- **Dormant**: automatically hidden from the active list after 24 hours without activity or when pushed out of the top 5 by more recent sessions. The binding remains intact and is still callable by its historical alias or session ID from the web; one successful call wakes it back to active.
- **Unbound**: clicking **New web chat**, running `/gemini unbind` or `/gemini cdp unbind`, deleting the DSH session, or binding with no activity for 30 days removes the binding and its tools automatically. Tool permissions always follow DSH itself.

## Automatic tab cleanup

Under **Advanced settings → Automatic tab cleanup**, **Idle tab cleanup** (`tabIdleMinutes`) defaults to 10 minutes. Enter a whole number from 0 to 1440. Setting it to 0 disables both idle and excess chat tab cleanup. The **Soft limit for managed tabs** (`maxManagedTabs`) defaults to 5 and accepts 1 to 50. The plugin checks every 30 seconds. Above the limit, it closes the least recently used background tabs first after at least one idle minute. Blank tabs from failed first sends get five minutes for retries.

The plugin checks that it opened the tab automatically. It leaves manually opened tabs, untracked tabs from earlier versions, foreground tabs and the last Gemini tab open. Drafts, attachments, ongoing work, uncertain deliveries and unsynced changes can also keep the count above the limit. Cleanup preserves the binding and chat history. Background checks leave the tab closed. Your next message reopens the original chat.

After a reload, the idle timer restarts only if the plugin can verify the same tab, account and chat. It temporarily stores timing and history entry information in the tab’s `sessionStorage`, without URLs, session IDs or chat content. If verification fails, the tab stays open. Reloading a blank tab after a failed first send rules it out for retries.

If the plugin detects a switch to another chat, account or site, it stops managing that tab even if you switch back immediately. DSH stays bound to the original chat. When several tabs show that chat on the same account, the plugin prefers a managed tab, then the original bound tab, then another match. A draft pauses sending. Choose **Open chat** to see the selected tab. After you unbind a chat, its synced, managed tab can close after one idle minute in the background.

## Waiting for and recovering a reply

When the dock is hidden, the elapsed time appears next to the Gemini sparkle if space permits. Click the sparkle to see the stage and elapsed time together in the summary. **Stop waiting locally** ends local reception and background checks. Gemini can keep generating, and manual recovery remains available. To cancel generation, use DSH’s own Stop button while receiving the reply.

A preview may pause while Gemini revises a paragraph, reformats a table or extends a code block. DSH saves the final text for each step so earlier drafts do not appear twice. In **Advanced settings**, **Reply timeout** defaults to 15 minutes without progress. **Post-tool timeout** defaults to 10 minutes of idle time without new text after an ordinary tool returns. Set either value to a whole number of minutes from 1 to 1440. Changes apply to the next turn. The bridge keeps waiting while the page shows active generation.

If DSH is interrupted or times out, keep the original tab open. The dock continues checking the web reply for a confirmed question. Expand the summary and choose **Tool details** to inspect calls. **Resume receiving** opens a read-only preview. If you close the window, choose **View progress** to return. Pausing the preview or closing the window leaves Gemini running.

Choose **Recover reply** in the original session when Gemini finishes. The bridge verifies the question and appends just the reply if the last local question is still unanswered. If the conversation has moved on or its order is uncertain, you can preview the verified reply. Recovery never resends the question or runs a tool again. Expand **Tool calls during interruption** below the recovered reply to see verified calls that missed their native cards. This log excludes arguments and output and stays out of model context.

## Auxiliary Task Routing & Advanced Settings

**Auxiliary task routing** handles titles, Timeline and summaries outside your bound web chat. `auto` selects another available API model, `model` prefers the model you selected, `tab` uses a temporary web tab, and `off` skips external auxiliary calls. If the selected model or provider is removed, settings show the fallback model or tell you when none is available.

Optional power-user options (`cdpUrl`, `mcpMentionName`, `port` when live-editable, `chromeBin`, and `chromeProfileDir`) live inside the collapsed **Advanced settings** section at the bottom of the plugin settings page. Plugin CDP requires the host runtime to provide a global `WebSocket` (such as Node.js 22 or newer). Without an explicit `cdpUrl` or `LOCALMCP_CDP_URL`, dedicated Chrome tries `http://127.0.0.1:9333` first and falls back to `http://127.0.0.1:9222`. `port` defaults to `19876` and accepts `0` (auto-assign) or `1024–65535`. Changing the port triggers a plugin reload and requires updating the gateway upstream config. Relevant environment variables include `LOCALMCP_CDP_URL`, `LOCALMCP_CHROME_BIN`, `LOCALMCP_CHROME_PROFILE_DIR`, `LOCALMCP_DEVTOOLS_ACTIVE_PORT`, `LOCALMCP_CDP_AUTO_LAUNCH`, `LOCALMCP_CDP_USE_DEFAULT_CHROME`, and `LOCALMCP_CDP_AUX_TAB`.

To move the dedicated Chrome profile, enter a local absolute path in **Chrome profile directory** (`chromeProfileDir`) under **Advanced settings**, choosing an empty or non-existent standalone directory. Leave it empty to restore the default location (or the configured environment variable or plugin override when set). If the dedicated Chrome is running when you save, migration waits until it closes normally while keeping the current path active. Use **Cancel** while waiting or after a failure, and **Retry** if migration fails while keeping the original directory. Cross-drive moves switch only after verification, then clean up the old directory and rebuildable web, code, graphics, and extension download caches. Sign-in data, extensions, sessions, and site storage are preserved, and DSH chat history and plugin binding files are never moved.

## Common Commands

Run `/gemini` to check status (`/localmcp` remains a compatible alias):

- `/gemini status` inspects binding and bridge status. `/gemini cdp` checks Chrome connection and tabs.
- `/gemini cdp launch` launches the dedicated browser. `/gemini cdp models` refreshes web models live.
- `/gemini cdp sync` pulls new web turns or reports conflicts. Success may resume an ordinary message at the head of the queue. Retries awaiting review stay paused. `/gemini cdp open` focuses the bound tab.
- `/gemini unbind` and `/gemini cdp unbind` remove the chat binding and its tools, just like **New web chat**. Send or remove retries awaiting review first.
- `/gemini token` displays the Bearer token (do not share). `/gemini rotate` rotates the token and requires updating your gateway upstream config.
