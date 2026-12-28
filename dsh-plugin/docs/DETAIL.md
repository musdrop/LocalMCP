# Gemini Web Native For DSH

Use Gemini Web directly inside DeepSeek Harness (DSH) and switch seamlessly to the browser to continue the same conversation. Chat, context sync, and pasted images run over local Chrome DevTools Protocol (CDP) — no public gateway required.

## Getting Started

1. After enabling the plugin, the activation card lets you launch the dedicated browser right away — or open **Plugins → Gemini Web Native For DSH** (or the compact **Gemini Web** card in **Settings → Models**) and click **Launch browser**. Sign in to Google / Gemini in the isolated Chrome window.
2. Click **Refresh models**. Discovered web models sync into the DSH model selector immediately: pick **Gemini Web (follow web)** to inherit the active browser selection, look for the **Web current** marker, or choose a specific model directly.
3. Open any session, pick a Gemini Web model, and send a message. The plugin automatically binds the session 1:1 to a web chat, bridges the session's DSH tools natively with DSH permissions, and streams responses back into DSH.
4. Click the Gemini sparkle icon in the conversation header to open the session dock (**Chat** and **Sessions** tabs) for focusing the web tab, syncing replies, resolving divergence, or jumping straight to **Settings ↗**. On blank new sessions with a Gemini Web model selected, a single-line onboarding bar appears only while Chrome is disconnected or waiting for sign-in.

The plugin detail header also displays a live status badge (`Connected · N models`, `Sign in required`, `Generating`, or `Disconnected`).

## Continuing on Both Sides

DSH sends unsynced recent context along with your next message. If you continue chatting directly on Gemini Web, wait for the reply to finish and click **Sync web chat**, run **`/gemini cdp sync`**, or let the plugin pull new turns automatically before the next send.

If both sides added turns, a slim amber alert bar appears even when the dock is collapsed. Open it to inspect turn counts and choose:

- **Merge sync**: keep both sides and advance the sync cursor.
- **Pull web only**: import only the new turns from Gemini Web.
- **Keep DSH (new chat)**: clear the old binding so the next DSH message starts a fresh web conversation.

Images pasted in DSH upload natively with your message. When Gemini calls `read_image`, the tool returns image metadata first; after the current turn finishes, the plugin uploads the queued images and path manifest via CDP in order for Gemini to analyze. Confirm your context and images are appropriate for the signed-in Google account.

## Session Tool Bridge MCP (Optional)

Copy the loopback MCP URL and Bearer token from **Plugins → Gemini Web Native For DSH**. This Streamable HTTP MCP server forwards session tool calls only (not chat history), listens on `http://127.0.0.1:19876/mcp` by default, and identifies itself as `LocalMCP`.

1. Publish that loopback URL as an authenticated HTTPS endpoint via a gateway or tunnel (such as the bundled **LocalMCP** gateway or any compatible service). Never expose the Chrome debug port or upstream token publicly.
2. Add the public HTTPS URL in **Gemini Connectors** using the exact name **`LocalMCP`** and complete authorization.
3. Ask Gemini to inspect your workspace. Tool calls inherit the target session's directory and DSH permission settings; active Gemini Web conversations echo calls and results live via native DSH tool cards.

**Tool exposure automatically follows the web chat binding** — there is no manual attach, remove, rename, or default-target control. Sending the first message with a Gemini Web model binds the session to a web chat and makes its tools available automatically; switching to a native or other model does not detach them, and Gemini Web can keep chatting and calling this session's tools directly from the web. Entering the bound DSH session again also quietly checks for and pulls web-only conversation updates in the background (diverged or busy sessions are left for explicit action). The **Sessions** tab and Plugin Settings show a read-only view of the active bound sessions (most recent up to 5), short IDs, directories, recent calls, and the dormant session count.

Because Gemini Web can silently drop a connector after an idle period or even during normal use, the plugin re-attaches the `@LocalMCP` mention on **every new DSH-originated message**. The next DSH message therefore self-heals the tool connection no matter how long the chat was idle or how many times the model was switched. The `<dsh-session-binding>` routing block (`dsh_session` alias and isolation rules) remains first-bound-only so it is not repeated every turn. Messages typed directly in the Gemini web UI cannot be rewritten by the plugin; if the connector drops there, mention `@LocalMCP` once manually or send one message from DSH to re-attach it automatically.

- **Active**: a bound session with activity (DSH usage, a Gemini Web turn, or a web-side tool call) within the last 24 hours. When several sessions are active, calls must pass `dsh_session` (alias, short ID, or full session ID); an omitted `dsh_session` is rejected with the active candidates instead of silently picking a default.
- **Dormant**: automatically hidden from the active list after 24 hours without activity or when pushed out of the top 5 by more recent sessions. The binding remains intact and is still callable by its historical alias or session ID from the web; one successful call wakes it back to active.
- **Unbound**: clicking **New web chat**, running `/gemini unbind` or `/gemini cdp unbind`, deleting the DSH session, or binding with no activity for 30 days removes the binding and its tools automatically. Tool permissions always follow DSH itself.

## Auxiliary Task Routing & Advanced Settings

**Auxiliary task routing** keeps title, Timeline, and summary calls out of your bound main web chat and works alongside **DSH Settings → Models → Auxiliary models**: `auto` selects another available API model, `model` pins a specific model, `tab` uses a temporary web tab, and `off` skips external auxiliary calls.

Optional power-user options (`cdpUrl`, `mcpMentionName`, `port` when live-editable, `chromeBin`, and `chromeProfileDir`) live inside the collapsed **Advanced settings** section at the bottom of the plugin settings page.

## Common Commands

Run `/gemini` to check status (`/localmcp` remains a compatible alias):

- `/gemini status` — inspect binding and bridge status; `/gemini cdp` — check Chrome connection and tabs.
- `/gemini cdp launch` — launch the dedicated browser; `/gemini cdp models` — refresh web models live.
- `/gemini cdp sync` — pull new web turns or report divergence; `/gemini cdp open` — focus the bound web tab; `/gemini cdp unbind` — clear the web chat binding.
- `/gemini unbind` — remove the current session's web chat binding, which automatically removes its tools (same as **New web chat** or `/gemini cdp unbind`).
- `/gemini token` — display the Bearer token (do not share); `/gemini rotate` — rotate the token and update your gateway upstream config.
