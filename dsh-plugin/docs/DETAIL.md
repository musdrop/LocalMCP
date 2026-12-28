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

Use the **Sessions** tab (shared between the dock and Plugin Settings) to view `Current` and `Default` badges, switch the default target, rename aliases inline with explicit **Save** / **Cancel** buttons, re-bridge a removed session, or inspect recent calls. When sharing one connector across sessions, pass `dsh_session` with an alias, short ID, or full session ID; omitting it routes to the default session.

## Auxiliary Task Routing & Advanced Settings

**Auxiliary task routing** keeps title, Timeline, and summary calls out of your bound main web chat and works alongside **DSH Settings → Models → Auxiliary models**: `auto` selects another available API model, `model` pins a specific model, `tab` uses a temporary web tab, and `off` skips external auxiliary calls.

Optional power-user options (`cdpUrl`, `mcpMentionName`, `port` when live-editable, `chromeBin`, and `chromeProfileDir`) live inside the collapsed **Advanced settings** section at the bottom of the plugin settings page.

## Common Commands

Run `/gemini` to check status (`/localmcp` remains a compatible alias):

- `/gemini status` — inspect binding and bridge status; `/gemini cdp` — check Chrome connection and tabs.
- `/gemini cdp launch` — launch the dedicated browser; `/gemini cdp models` — refresh web models live.
- `/gemini cdp sync` — pull new web turns or report divergence; `/gemini cdp open` — focus the bound web tab; `/gemini cdp unbind` — clear the web chat binding.
- `/gemini bind [alias]` — bridge the current session and make it default; `/gemini add [alias]` — bridge without changing default; `/gemini default` — set the current session as default.
- `/gemini unbind` — remove the current session from the tool bridge; `/gemini clear` — remove all bridged sessions.
- `/gemini token` — display the Bearer token (do not share); `/gemini rotate` — rotate the token and update your gateway upstream config.
