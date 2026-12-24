// LocalMCP — local management panel (single self-contained HTML document).
//
// The document is inlined (CSS + JS) so it can be served with a strict CSP and
// no external requests. Everything dynamic is inserted with textContent /
// input.value; no server-provided string is ever placed into innerHTML.
//
// Layout:
//   topbar  — brand, live indicator, tunnel status pill, theme + refresh
//   hero    — the one thing users need: the public MCP URL to paste, 3 steps,
//             key facts, and a risk strip when a protection layer is off
//   tabs    — 概览 / 权限与工作区 / 活动
//   toasts  — action feedback; dialog — confirmation for unsafe actions
//
// Element ids used by the tests: workspaceInput, btnReconnect.

export function buildPanelHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>LocalMCP · 本地管理面板</title>
<script>
(function () {
  var t = '';
  try {
    // Deep link wins: #token=…&theme=dark|light
    var m = /(?:^|[#&])theme=(light|dark)/.exec(location.hash || '');
    if (m) t = m[1];
    if (!t) t = localStorage.getItem('localmcp.theme') || '';
    if (t !== 'light' && t !== 'dark') {
      t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
    }
  } catch (e) { if (t !== 'light') t = 'dark'; }
  document.documentElement.setAttribute('data-theme', t);
})();
</script>
<style>
  :root {
    color-scheme: light;
    --bg: #f5f6f8; --surface: #ffffff; --surface-2: #f3f5f8; --surface-3: #eaeef3;
    --border: #e3e6eb; --border-strong: #cdd3dc;
    --text: #11151b; --muted: #566072; --faint: #8a93a2;
    --accent: #2563eb; --accent-weak: #e9f0ff; --on-accent: #ffffff;
    --ok: #15803d; --ok-weak: #e8f6ec; --warn: #b45309; --warn-weak: #fdf2e2; --danger: #c02626; --danger-weak: #fdecec;
    --shadow: 0 1px 2px rgba(16, 24, 40, .05), 0 12px 30px -16px rgba(16, 24, 40, .18);
    --radius: 14px; --radius-sm: 9px;
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  }
  [data-theme="dark"] {
    color-scheme: dark;
    --bg: #0a0c10; --surface: #11141a; --surface-2: #161a22; --surface-3: #1d222c;
    --border: #232936; --border-strong: #313949;
    --text: #e9ecf1; --muted: #9aa3b2; --faint: #6d7686;
    --accent: #5b9dff; --accent-weak: #152238; --on-accent: #06101f;
    --ok: #4ade80; --ok-weak: #12271a; --warn: #fbbf24; --warn-weak: #2a2010; --danger: #f87171; --danger-weak: #2c1517;
    --shadow: 0 1px 2px rgba(0, 0, 0, .45), 0 16px 36px -18px rgba(0, 0, 0, .7);
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html { -webkit-text-size-adjust: 100%; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 14px; line-height: 1.55; -webkit-font-smoothing: antialiased; }
  h1, h2, h3, p { margin: 0; }
  code, .mono { font-family: var(--mono); font-size: 12.5px; }
  a { color: var(--accent); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }

  .shell { max-width: 1120px; margin: 0 auto; padding: 0 24px 48px; }

  /* ---------- topbar ---------- */
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 0 14px; position: sticky; top: 0; z-index: 20; background: color-mix(in srgb, var(--bg) 86%, transparent); backdrop-filter: saturate(140%) blur(8px); }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .logo { width: 30px; height: 30px; border-radius: 9px; background: var(--accent); color: var(--on-accent); display: grid; place-items: center; flex: none; }
  .brand-name { font-weight: 650; font-size: 15.5px; letter-spacing: .01em; }
  .chip { font-size: 11.5px; color: var(--muted); background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
  .topbar-actions { display: flex; align-items: center; gap: 8px; }
  .live { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); white-space: nowrap; }
  .live i { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 0 currentColor; animation: pulse 2.4s ease-out infinite; }
  .live.off i { background: var(--faint); animation: none; }
  @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(34, 197, 94, .45); } 70% { box-shadow: 0 0 0 7px rgba(34, 197, 94, 0); } 100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0); } }

  /* ---------- primitives ---------- */
  .pill { display: inline-flex; align-items: center; gap: 6px; border-radius: 999px; padding: 3px 11px; font-size: 12px; font-weight: 600; border: 1px solid transparent; white-space: nowrap; }
  .pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .85; }
  .pill.ok { color: var(--ok); background: var(--ok-weak); border-color: color-mix(in srgb, var(--ok) 30%, transparent); }
  .pill.warn { color: var(--warn); background: var(--warn-weak); border-color: color-mix(in srgb, var(--warn) 32%, transparent); }
  .pill.err { color: var(--danger); background: var(--danger-weak); border-color: color-mix(in srgb, var(--danger) 32%, transparent); }
  .pill.muted { color: var(--muted); background: var(--surface-2); border-color: var(--border); }
  .pill.busy::before { animation: blink 1.1s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: .25; } }

  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; padding: 0 13px; font: inherit; font-size: 13px; font-weight: 550; color: var(--text); background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); cursor: pointer; white-space: nowrap; transition: background .14s ease, border-color .14s ease, transform .08s ease; }
  .btn:hover:not(:disabled) { background: var(--surface-2); }
  .btn:active:not(:disabled) { transform: translateY(1px); }
  .btn:disabled { opacity: .5; cursor: not-allowed; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 88%, #000); }
  .btn.danger { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, transparent); background: transparent; }
  .btn.danger:hover:not(:disabled) { background: var(--danger-weak); }
  .btn.sm { height: 30px; padding: 0 10px; font-size: 12.5px; }
  .btn.copied { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
  .btn svg { flex: none; }
  .icon-btn { width: 34px; height: 34px; display: grid; place-items: center; border-radius: var(--radius-sm); border: 1px solid transparent; background: transparent; color: var(--muted); cursor: pointer; }
  .icon-btn:hover { background: var(--surface-2); color: var(--text); }

  .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); padding: 20px; min-width: 0; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .card-title { font-size: 14.5px; font-weight: 650; display: flex; align-items: center; gap: 8px; }
  .card-title svg { color: var(--muted); }
  .hint { color: var(--muted); font-size: 12.5px; margin-top: 10px; line-height: 1.6; }
  .hint code { background: var(--surface-2); border-radius: 5px; padding: 1px 5px; }
  .hint code { word-break: break-all; }
  .faint { color: var(--faint); font-size: 12px; }

  .field { min-width: 0; }
  .field + .field { margin-top: 14px; }
  .field label, .url-label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
  .field-row { display: flex; gap: 8px; align-items: stretch; }
  .field-row input, .url-input { flex: 1 1 auto; min-width: 0; height: 34px; padding: 0 11px; font: inherit; font-family: var(--mono); font-size: 12.5px; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm); outline: none; text-overflow: ellipsis; }
  .field-row input:focus, .url-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); background: var(--surface); }
  .field-row input::placeholder { color: var(--faint); }
  .field-error { color: var(--danger); font-size: 12.5px; margin-top: 8px; }

  /* ---------- notice ---------- */
  .notice { display: flex; gap: 10px; align-items: flex-start; border-radius: var(--radius-sm); padding: 11px 14px; margin-bottom: 14px; font-size: 13px; border: 1px solid var(--border); background: var(--surface); }
  .notice svg { flex: none; margin-top: 1px; }
  .notice.warn { color: var(--warn); background: var(--warn-weak); border-color: color-mix(in srgb, var(--warn) 30%, transparent); }
  .notice.err { color: var(--danger); background: var(--danger-weak); border-color: color-mix(in srgb, var(--danger) 30%, transparent); }

  /* ---------- hero ---------- */
  .hero { padding: 24px; background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 6%, var(--surface)), var(--surface) 70%); }
  .hero-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
  .hero h1 { font-size: 21px; font-weight: 680; letter-spacing: -.01em; }
  .hero-sub { color: var(--muted); font-size: 13.5px; margin-top: 6px; max-width: 60em; }
  .url { margin-top: 18px; }
  .url-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .url-row { display: flex; gap: 10px; align-items: stretch; }
  .url-input { height: 44px; font-size: 13.5px; padding: 0 14px; }
  .url-row .btn { height: 44px; padding: 0 18px; font-size: 13.5px; }
  .steps { list-style: none; margin: 18px 0 0; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr) minmax(0, 1fr); gap: 10px; }
  .steps li { display: flex; gap: 10px; align-items: flex-start; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 11px 12px; min-width: 0; }
  .step-n { flex: none; width: 20px; height: 20px; border-radius: 50%; background: var(--accent-weak); color: var(--accent); font-size: 11.5px; font-weight: 700; display: grid; place-items: center; margin-top: 1px; }
  .steps b { display: block; font-size: 13px; font-weight: 620; }
  .steps span.t { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; text-wrap: pretty; }
  .facts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 14px; }
  .fact { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 10px 12px; min-width: 0; }
  .fact-k { display: block; font-size: 11.5px; color: var(--muted); }
  .fact-v { display: block; font-size: 13px; font-weight: 600; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .risk { display: flex; align-items: center; gap: 12px; margin-top: 14px; padding: 11px 14px; border-radius: var(--radius-sm); background: var(--warn-weak); border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent); color: var(--warn); }
  .risk svg { flex: none; }
  .risk ul { list-style: none; margin: 0; padding: 0; font-size: 12.5px; line-height: 1.6; flex: 1 1 auto; min-width: 0; }
  .risk .btn { flex: none; }

  /* ---------- tabs ---------- */
  .tabs { display: flex; gap: 4px; margin: 20px 0 16px; border-bottom: 1px solid var(--border); overflow-x: auto; scrollbar-width: none; }
  .tabs::-webkit-scrollbar { display: none; }
  .tab { position: relative; display: inline-flex; align-items: center; gap: 7px; padding: 10px 14px; font: inherit; font-size: 13.5px; font-weight: 600; color: var(--muted); background: transparent; border: 0; border-radius: var(--radius-sm) var(--radius-sm) 0 0; cursor: pointer; white-space: nowrap; }
  .tab:hover { color: var(--text); background: var(--surface-2); }
  .tab[aria-selected="true"] { color: var(--text); }
  .tab[aria-selected="true"]::after { content: ""; position: absolute; left: 10px; right: 10px; bottom: -1px; height: 2px; border-radius: 2px; background: var(--accent); }
  .tab-count { font-size: 11px; font-weight: 700; color: var(--muted); background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 0 7px; line-height: 18px; font-variant-numeric: tabular-nums; }
  .panel { display: grid; gap: 16px; }
  .grid-2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
  .grid-2 { align-items: start; }

  /* ---------- kv / metrics ---------- */
  .kv { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 9px 14px; align-items: baseline; font-size: 13px; }
  .kv dt { color: var(--muted); font-size: 12.5px; }
  .kv dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
  .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 14px; }
  .metric { background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 9px 11px; min-width: 0; }
  .metric .m-k { display: block; font-size: 11.5px; color: var(--muted); }
  .metric .m-v { display: block; font-size: 17px; font-weight: 650; margin-top: 2px; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .metric .m-v.sm { font-size: 12.5px; font-weight: 600; line-height: 1.5; }
  .fold { margin-top: 14px; border-top: 1px solid var(--border); padding-top: 12px; }
  .fold summary { cursor: pointer; font-size: 12.5px; font-weight: 600; color: var(--muted); list-style: none; display: inline-flex; align-items: center; gap: 6px; }
  .fold summary::-webkit-details-marker { display: none; }
  .fold summary::before { content: "▸"; font-size: 11px; transition: transform .15s ease; }
  .fold[open] summary::before { transform: rotate(90deg); }
  .fold .kv { margin-top: 10px; }
  .card-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; }

  /* ---------- switches ---------- */
  .switch-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; border-top: 1px solid var(--border); }
  .switch-row:first-of-type { border-top: 0; padding-top: 0; }
  .switch-title { font-size: 13.5px; font-weight: 620; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .state { font-size: 11.5px; font-weight: 600; border-radius: 999px; padding: 1px 8px; border: 1px solid var(--border); color: var(--muted); background: var(--surface-2); }
  .state.on { color: var(--ok); background: var(--ok-weak); border-color: color-mix(in srgb, var(--ok) 30%, transparent); }
  .state.off { color: var(--warn); background: var(--warn-weak); border-color: color-mix(in srgb, var(--warn) 32%, transparent); }
  .switch-desc { color: var(--muted); font-size: 12.5px; margin-top: 4px; max-width: 60ch; }
  .switch { flex: none; width: 44px; height: 25px; border-radius: 999px; border: 1px solid var(--border-strong); background: var(--surface-3); position: relative; cursor: pointer; padding: 0; transition: background .16s ease, border-color .16s ease; }
  .switch .knob { position: absolute; top: 2px; left: 2px; width: 19px; height: 19px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, .3); transition: transform .16s ease; }
  .switch[aria-checked="true"] { background: var(--accent); border-color: var(--accent); }
  .switch[aria-checked="true"] .knob { transform: translateX(19px); }
  .danger-zone { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-top: 14px; padding-top: 14px; border-top: 1px dashed var(--border-strong); }

  /* ---------- modes ---------- */
  .mode-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .mode-card { text-align: left; display: flex; flex-direction: column; gap: 4px; padding: 14px; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--border); cursor: pointer; font: inherit; color: var(--text); transition: border-color .14s ease, background .14s ease; }
  .mode-card:hover:not(:disabled) { border-color: var(--border-strong); }
  .mode-card:disabled { opacity: .55; cursor: not-allowed; }
  .mode-card[aria-checked="true"] { border-color: var(--accent); background: var(--accent-weak); box-shadow: inset 0 0 0 1px var(--accent); }
  .mode-t { display: flex; align-items: center; gap: 8px; font-size: 13.5px; font-weight: 650; }
  .mode-t .cur { margin-left: auto; font-size: 11px; font-weight: 700; color: var(--accent); }
  .mode-d { color: var(--muted); font-size: 12.5px; line-height: 1.55; }
  .mode-card[aria-checked="true"] .mode-d { color: var(--text); opacity: .8; }

  /* ---------- tools ---------- */
  .tool-group + .tool-group { margin-top: 14px; }
  .tool-group-head { display: flex; align-items: baseline; gap: 8px; font-size: 12px; font-weight: 650; color: var(--muted); margin-bottom: 6px; }
  .tool-items { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .tool-item { display: grid; grid-template-columns: 128px 84px minmax(0, 1fr); gap: 10px; align-items: baseline; padding: 7px 10px; border-radius: 8px; background: var(--surface-2); border: 1px solid transparent; font-size: 12.5px; }
  .tool-item code { color: var(--text); font-weight: 600; }
  .tool-item .tool-label { color: var(--text); font-weight: 550; }
  .tool-item .tool-desc { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tool-item.off { opacity: .55; }
  .tool-item.off code { text-decoration: line-through; text-decoration-color: var(--faint); }

  /* ---------- audit / logs ---------- */
  .seg { display: inline-flex; padding: 2px; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--border); }
  .seg-btn { font: inherit; font-size: 12.5px; font-weight: 600; color: var(--muted); background: transparent; border: 0; border-radius: 7px; padding: 4px 11px; cursor: pointer; }
  .seg-btn.on { background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0, 0, 0, .12); }
  .audit-list { display: flex; flex-direction: column; gap: 6px; max-height: 420px; overflow: auto; padding-right: 2px; }
  .audit-item { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 9px 11px; background: var(--surface-2); }
  .audit-head { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
  .audit-time { color: var(--muted); font-size: 12px; font-family: var(--mono); font-variant-numeric: tabular-nums; }
  .audit-tool { font-family: var(--mono); font-size: 12.5px; font-weight: 650; }
  .audit-status { font-size: 11.5px; font-weight: 650; border-radius: 999px; padding: 1px 8px; }
  .audit-status.ok { color: var(--ok); background: var(--ok-weak); }
  .audit-status.fail { color: var(--danger); background: var(--danger-weak); }
  .audit-dur { margin-left: auto; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .audit-args { color: var(--muted); font-size: 12px; margin-top: 5px; font-family: var(--mono); overflow-wrap: anywhere; }
  .audit-detail { margin-top: 6px; }
  .audit-detail summary { cursor: pointer; color: var(--accent); font-size: 12px; font-weight: 600; list-style: none; }
  .audit-detail summary::-webkit-details-marker { display: none; }
  .audit-detail summary::before { content: "▸ "; }
  .audit-detail[open] summary::before { content: "▾ "; }
  pre.logs, pre.diff { margin: 8px 0 0; background: var(--surface-3); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 11px 12px; font-family: var(--mono); font-size: 12px; line-height: 1.6; color: var(--text); white-space: pre-wrap; word-break: break-word; overflow: auto; }
  pre.logs { max-height: 300px; }
  pre.diff { max-height: 280px; }
  .empty { display: grid; place-items: center; gap: 6px; text-align: center; color: var(--faint); font-size: 13px; padding: 28px 8px; }

  /* ---------- footer / locked / toasts / dialog ---------- */
  .foot { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; color: var(--faint); font-size: 12px; margin-top: 26px; padding-top: 16px; border-top: 1px solid var(--border); }
  .foot code { font-size: 11.5px; }
  .locked { display: grid; place-items: center; padding: 56px 0; }
  .locked-card { max-width: 460px; text-align: center; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); padding: 28px 24px; }
  .locked-ic { width: 44px; height: 44px; border-radius: 12px; background: var(--accent-weak); color: var(--accent); display: grid; place-items: center; margin: 0 auto 14px; }
  .locked-card h2 { font-size: 16px; font-weight: 650; }
  .locked-card p { color: var(--muted); font-size: 13px; margin-top: 8px; line-height: 1.7; }
  .locked-card code { background: var(--surface-2); border-radius: 6px; padding: 1px 6px; }
  body.locked .app-main { display: none; }

  .toasts { position: fixed; right: 20px; bottom: 20px; z-index: 60; display: flex; flex-direction: column; gap: 8px; max-width: min(380px, calc(100vw - 40px)); }
  .toast { display: flex; align-items: flex-start; gap: 10px; background: var(--surface); color: var(--text); border: 1px solid var(--border-strong); border-left: 3px solid var(--accent); border-radius: var(--radius-sm); box-shadow: var(--shadow); padding: 10px 12px; font-size: 13px; animation: toast-in .18s ease-out; }
  .toast.ok { border-left-color: var(--ok); }
  .toast.warn { border-left-color: var(--warn); }
  .toast.err { border-left-color: var(--danger); }
  .toast span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
  .toast-x { flex: none; border: 0; background: transparent; color: var(--faint); cursor: pointer; font-size: 15px; line-height: 1; padding: 0 2px; }
  .toast.out { opacity: 0; transform: translateY(6px); transition: opacity .2s ease, transform .2s ease; }
  @keyframes toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

  dialog { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); box-shadow: var(--shadow); padding: 22px; max-width: 440px; width: calc(100vw - 40px); }
  dialog::backdrop { background: rgba(8, 10, 14, .5); backdrop-filter: blur(2px); }
  .dlg-title { font-size: 15.5px; font-weight: 650; }
  .dlg-body { color: var(--muted); font-size: 13px; margin-top: 8px; line-height: 1.65; }
  .dlg-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }

  /* laptop: tighten the densest table-like rows before columns collapse */
  @media (max-width: 1100px) {
    .tool-item { grid-template-columns: 118px 76px minmax(0, 1fr); }
  }
  /* tablet / narrow window: single column, but keep short tiles side by side */
  @media (max-width: 900px) {
    .shell { padding: 0 16px 36px; }
    .grid-2, .steps, .mode-grid { grid-template-columns: minmax(0, 1fr); }
    .facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .url-row { flex-direction: column; }
    .url-row .btn { height: 40px; }
    .hero { padding: 18px; }
    .tool-item { grid-template-columns: minmax(0, 1fr); gap: 2px; }
    .risk { flex-wrap: wrap; }
    .live { display: none; }
  }
  /* phone */
  @media (max-width: 560px) {
    .shell { padding: 0 12px 28px; }
    .topbar { flex-wrap: wrap; padding: 12px 0 10px; gap: 8px; }
    #versionChip { display: none; }
    .card { padding: 16px; }
    .hero { padding: 16px; }
    .hero h1 { font-size: 19px; }
    .steps li { padding: 10px; }
    .kv { grid-template-columns: 84px minmax(0, 1fr); }
    .field-row { flex-wrap: wrap; }
    .field-row input { flex: 1 1 180px; }
    .metric { padding: 8px 9px; }
    .metric .m-v { font-size: 15px; }
    .switch-row, .danger-zone { gap: 12px; }
    .toasts { left: 12px; right: 12px; bottom: 12px; max-width: none; }
    dialog { padding: 18px; }
  }
  /* touch: comfortable hit targets */
  @media (pointer: coarse) {
    .btn { height: 40px; padding: 0 16px; }
    .btn.sm { height: 36px; padding: 0 12px; }
    .icon-btn { width: 40px; height: 40px; }
    .switch { width: 52px; height: 30px; }
    .switch .knob { width: 24px; height: 24px; }
    .switch[aria-checked="true"] .knob { transform: translateX(22px); }
    .tab { padding: 12px 16px; }
    .seg-btn { padding: 7px 14px; }
  }
  @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <span class="logo" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7H7a5 5 0 0 0 0 10h2"/><path d="M15 7h2a5 5 0 0 1 0 10h-2"/><path d="M8 12h8"/></svg></span>
      <span class="brand-name">LocalMCP</span>
      <span class="chip" id="versionChip">—</span>
    </div>
    <div class="topbar-actions">
      <span class="live" id="live" title="每 1.5 秒自动刷新状态"><i></i><span id="liveText">实时</span></span>
      <span class="pill muted" id="connBadge">连接中…</span>
      <button class="icon-btn" id="btnTheme" type="button" aria-label="切换明暗主题" title="切换明暗主题"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg></button>
      <button class="icon-btn" id="btnRefreshTop" type="button" aria-label="立即刷新" title="立即刷新"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg></button>
    </div>
  </header>

  <div class="notice" id="notice" role="alert" hidden></div>

  <section class="locked" id="locked" hidden>
    <div class="locked-card">
      <div class="locked-ic" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg></div>
      <h2>需要管理令牌</h2>
      <p>用终端里打印的完整链接打开：</p>
      <p><code>http://127.0.0.1:&lt;端口&gt;/panel#token=…</code></p>
      <p class="faint">链接每次启动都会变，仅本机有效。</p>
    </div>
  </section>

  <main class="app-main">
    <section class="card hero" aria-labelledby="heroTitle">
      <div class="hero-head">
        <div>
          <h1 id="heroTitle">工作区隧道控制台</h1>
          <p class="hero-sub">Gemini、ChatGPT、Claude 等网页端 AI 通过这个地址调用你电脑上的工具。</p>
        </div>
      </div>

      <div class="url">
        <div class="url-head">
          <label class="url-label" for="publicMcpUrl">公网 MCP 地址</label>
          <span class="faint" id="publicProvider">—</span>
        </div>
        <div class="url-row">
          <input id="publicMcpUrl" class="url-input" type="text" readonly spellcheck="false" placeholder="隧道未连接…" aria-describedby="publicHint">
          <button class="btn primary" id="btnCopyPublic" type="button" data-copy="publicMcpUrl"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><span class="btn-label">复制地址</span></button>
        </div>
        <p class="hint" id="publicHint">—</p>
      </div>

      <ol class="steps">
        <li><span class="step-n">1</span><div><b>复制地址</b><span class="t">粘贴到 Gemini 等网页端的自定义 MCP 连接器</span></div></li>
        <li><span class="step-n">2</span><div><b>粘贴令牌</b><span class="t">同意页弹出时，粘贴 Owner Token 并点 Approve</span></div></li>
        <li><span class="step-n">3</span><div><b>正常对话</b><span class="t">回到这些 AI 照常提问，调用记录在「活动」</span></div></li>
      </ol>

      <div class="facts">
        <div class="fact"><span class="fact-k">工作区</span><span class="fact-v mono" id="factWorkspace" title="">—</span></div>
        <div class="fact"><span class="fact-k">权限模式</span><span class="fact-v" id="factMode">—</span></div>
        <div class="fact"><span class="fact-k">保护</span><span class="fact-v" id="factProtection">—</span></div>
        <div class="fact"><span class="fact-k">已连接</span><span class="fact-v" id="factUptime">—</span></div>
      </div>

      <div class="risk" id="heroWarn" hidden>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>
        <ul id="heroWarnList"></ul>
        <button class="btn sm" id="btnRestoreProtection" type="button">恢复保护</button>
      </div>
    </section>

    <div class="tabs" role="tablist" aria-label="面板分区">
      <button class="tab" role="tab" id="tab-overview" data-tab="overview" aria-controls="panel-overview" aria-selected="true" tabindex="0" type="button">概览</button>
      <button class="tab" role="tab" id="tab-access" data-tab="access" aria-controls="panel-access" aria-selected="false" tabindex="-1" type="button">权限与工作区</button>
      <button class="tab" role="tab" id="tab-activity" data-tab="activity" aria-controls="panel-activity" aria-selected="false" tabindex="-1" type="button">活动<span class="tab-count" id="auditCount">0</span></button>
    </div>

    <section class="panel" id="panel-overview" role="tabpanel" data-panel="overview" aria-labelledby="tab-overview">
      <div class="grid-2">
        <article class="card">
          <div class="card-head"><h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7H7a5 5 0 0 0 0 10h2"/><path d="M15 7h2a5 5 0 0 1 0 10h-2"/><path d="M8 12h8"/></svg>连接信息</h2></div>
          <div class="field">
            <label for="localMcpUrl">本地 MCP 地址（仅本机）</label>
            <div class="field-row">
              <input id="localMcpUrl" type="text" readonly spellcheck="false" value="">
              <button class="btn sm" type="button" data-copy="localMcpUrl"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><span class="btn-label">复制</span></button>
            </div>
          </div>
          <div class="field">
            <label for="oauthUrl">OAuth 发现地址（仅部分客户端需要）</label>
            <div class="field-row">
              <input id="oauthUrl" type="text" readonly spellcheck="false" value="">
              <button class="btn sm" type="button" data-copy="oauthUrl"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><span class="btn-label">复制</span></button>
            </div>
          </div>
          <div class="field">
            <label for="tokenValue">Owner Token</label>
            <div class="field-row">
              <input id="tokenValue" type="text" readonly spellcheck="false" value="">
              <button class="btn sm" id="btnToggleToken" type="button"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg><span class="btn-label" id="btnToggleTokenLabel">显示</span></button>
              <button class="btn sm" type="button" data-copy-token id="btnCopyToken"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><span class="btn-label">复制</span></button>
            </div>
            <p class="hint" id="tokenHint">—</p>
          </div>
        </article>

        <article class="card">
          <div class="card-head"><h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l6-5-6-5"/><path d="M12 19h8"/></svg>隧道</h2><span class="pill muted" id="tunnelBadge">—</span></div>
          <dl class="kv">
            <dt>提供商</dt><dd id="tunnelProvider">—</dd>
          </dl>
          <div class="metrics">
            <div class="metric"><span class="m-k">自动重连</span><span class="m-v" id="reconnectCount">0</span></div>
            <div class="metric"><span class="m-k">连续失败</span><span class="m-v" id="consecutiveFailures">0</span></div>
            <div class="metric"><span class="m-k">下次重试</span><span class="m-v sm" id="nextRetry">—</span></div>
          </div>
          <details class="fold" id="tunnelFold">
            <summary>连接详情与错误</summary>
            <dl class="kv">
              <dt>最近错误</dt><dd class="mono" id="tunnelError">—</dd>
              <dt>回退记录</dt><dd class="mono" id="tunnelFallback">—</dd>
              <dt>连接开始</dt><dd id="connectedSince">—</dd>
              <dt>最近断开</dt><dd id="lastDisconnectAt">—</dd>
            </dl>
          </details>
          <div class="card-actions">
            <button class="btn primary" id="btnReconnect" type="button">立即重连</button>
          </div>
          <p class="hint">断线会自动重连。Quick / localhost.run 每次重连地址都会变，Named Tunnel 不会。</p>
        </article>
      </div>

      <article class="card">
        <div class="card-head"><h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.5-3 8.3-7 9-4-.7-7-4.5-7-9V6z"/></svg>安全开关</h2></div>
        <div class="switch-row">
          <div class="switch-text">
            <div class="switch-title">路径沙箱 <span class="state" id="swSandboxState">—</span></div>
            <p class="switch-desc">文件工具只能访问当前工作区。</p>
          </div>
          <button class="switch" id="swSandbox" type="button" role="switch" aria-checked="true" aria-label="路径沙箱"><span class="knob"></span></button>
        </div>
        <div class="switch-row">
          <div class="switch-text">
            <div class="switch-title">敏感路径过滤 <span class="state" id="swSensitiveState">—</span></div>
            <p class="switch-desc">拦截 .env、私钥、.git/.ssh 和状态目录。</p>
          </div>
          <button class="switch" id="swSensitive" type="button" role="switch" aria-checked="true" aria-label="敏感路径过滤"><span class="knob"></span></button>
        </div>
        <div class="danger-zone">
          <div class="switch-text">
            <div class="switch-title">吊销全部 OAuth 授权</div>
            <p class="switch-desc">清空已授权的客户端和令牌，这些 AI 需要重新授权。</p>
          </div>
          <button class="btn danger" id="btnRevokeOAuth" type="button">吊销</button>
        </div>
      </article>
    </section>

    <section class="panel" id="panel-access" role="tabpanel" data-panel="access" aria-labelledby="tab-access" hidden>
      <article class="card">
        <div class="card-head"><h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.5-3 8.3-7 9-4-.7-7-4.5-7-9V6z"/></svg>权限模式</h2><span class="faint">立即生效，无需重启</span></div>
        <div class="mode-grid" role="radiogroup" aria-label="权限模式">
          <button class="mode-card" type="button" role="radio" aria-checked="false" data-mode="readonly">
            <span class="mode-t">只读<span class="cur"></span></span>
            <span class="mode-d">只能列出、搜索、读取文件。</span>
          </button>
          <button class="mode-card" type="button" role="radio" aria-checked="false" data-mode="write">
            <span class="mode-t">写入<span class="cur"></span></span>
            <span class="mode-d">加上创建、覆写、编辑和批量补丁。</span>
          </button>
          <button class="mode-card" type="button" role="radio" aria-checked="false" data-mode="full">
            <span class="mode-t">完整<span class="cur"></span></span>
            <span class="mode-d">再加上执行命令（以你的身份运行，不是沙箱）。</span>
          </button>
        </div>
      </article>

      <div class="grid-2">
        <article class="card">
          <div class="card-head"><h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>工作区</h2></div>
          <div class="field">
            <label for="workspaceInput">工作区路径（绝对路径或 ~/xxx，必须已存在）</label>
            <div class="field-row">
              <input id="workspaceInput" type="text" spellcheck="false" autocomplete="off" placeholder="例如 D:\\projects\\my-repo">
              <button class="btn primary" id="btnSetWorkspace" type="button">切换工作区</button>
            </div>
            <p class="field-error" id="wsError" hidden></p>
            <p class="hint">当前：<code id="workspaceCurrent">—</code><br>启动时：<code id="workspaceDefault">—</code></p>
          </div>
          <div class="card-actions">
            <button class="btn sm" id="btnResetWorkspace" type="button">恢复启动时工作区</button>
          </div>
          <p class="hint">切换后工具立即改用新目录，旧目录不能再访问。权限模式不变。</p>
        </article>

        <article class="card">
          <div class="card-head"><h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l6-5-6-5"/><path d="M12 19h8"/></svg>可用工具</h2><span class="chip" id="toolCount">—</span></div>
          <div id="toolList"></div>
          <p class="hint">灰色表示当前模式不可用，调用会被拒绝。</p>
        </article>
      </div>
    </section>

    <section class="panel" id="panel-activity" role="tabpanel" data-panel="activity" aria-labelledby="tab-activity" hidden>
      <article class="card">
        <div class="card-head">
          <h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v4l3 2"/><circle cx="12" cy="12" r="9"/></svg>工具调用记录</h2>
          <div class="seg" role="group" aria-label="按结果筛选">
            <button class="seg-btn on" type="button" data-filter="all">全部</button>
            <button class="seg-btn" type="button" data-filter="ok">成功</button>
            <button class="seg-btn" type="button" data-filter="fail">失败</button>
          </div>
        </div>
        <div id="auditList" class="audit-list"><div class="empty">加载中…</div></div>
      </article>

      <article class="card">
        <div class="card-head">
          <h2 class="card-title"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l6-5-6-5"/><path d="M12 19h8"/></svg>隧道日志</h2>
          <button class="btn sm" type="button" data-copy="tunnelLogs"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><span class="btn-label">复制日志</span></button>
        </div>
        <pre class="logs" id="tunnelLogs">—</pre>
      </article>
    </section>

    <footer class="foot">
      <span>LocalMCP <span id="footVersion">—</span></span><span>·</span>
      <span>仅本机可访问</span><span>·</span>
      <span>状态目录 <code id="footStateDir">—</code></span>
    </footer>
  </main>
</div>

<div class="toasts" id="toasts" aria-live="polite" aria-atomic="false"></div>

<dialog id="confirmDialog" aria-labelledby="dlgTitle" aria-describedby="dlgBody">
  <div class="dlg-title" id="dlgTitle">确认</div>
  <p class="dlg-body" id="dlgBody"></p>
  <div class="dlg-actions">
    <button class="btn" id="dlgCancel" type="button">取消</button>
    <button class="btn primary" id="dlgConfirm" type="button">确认</button>
  </div>
</dialog>

<script>
(function () {
  'use strict';

  var TOKEN = '';
  try { TOKEN = new URLSearchParams(location.hash.slice(1)).get('token') || ''; } catch (e) { TOKEN = ''; }

  var POLL_STATUS_MS = 1500;
  var POLL_AUDIT_MS = 3000;
  var state = {
    status: null, showToken: false, tokenTimer: null, tab: 'overview', filter: 'all', audit: [],
    statusInFlight: false, auditInFlight: false, stopped: false, lastOk: 0, wsBusy: false, wsDirty: false, modeBusy: false
  };

  var TOOL_META = {
    list_dir: { group: 'read', label: '列出目录', desc: '按深度列出工作区目录树' },
    search_files: { group: 'read', label: '搜索内容', desc: '正则或字面量搜索文本文件' },
    find_files: { group: 'read', label: '查找文件', desc: '按路径 glob 查找文件' },
    read_file: { group: 'read', label: '读取文件', desc: '按行读取文本文件' },
    get_file_info: { group: 'read', label: '文件信息', desc: '大小、修改时间与 SHA-256' },
    workspace_info: { group: 'read', label: '工作区信息', desc: '当前根目录、模式与工具清单' },
    write_file: { group: 'write', label: '写入文件', desc: '创建或整体覆写文件' },
    edit_file: { group: 'write', label: '精确编辑', desc: '唯一匹配的字符串替换' },
    apply_patch: { group: 'write', label: '批量补丁', desc: '多文件创建/替换/删除，失败回滚' },
    run_command: { group: 'shell', label: '执行命令', desc: '以你的身份运行 shell 命令' }
  };
  var TOOL_GROUPS = [
    { key: 'read', title: '只读', note: '所有模式可用' },
    { key: 'write', title: '写入', note: '写入 / 完整模式' },
    { key: 'shell', title: '命令', note: '仅完整模式' }
  ];
  var MODE_LABEL = { readonly: '只读', write: '写入', full: '完整' };
  var STATE_LABEL = { connected: '已连接', connecting: '连接中', reconnecting: '重连中', stopped: '已停止', disabled: '未启用', idle: '未启动' };

  function $(id) { return document.getElementById(id); }
  function setText(id, v) { var el = $(id); if (el) el.textContent = (v === undefined || v === null || v === '') ? '—' : String(v); }
  function setValue(id, v) { var el = $(id); if (el) el.value = (v === undefined || v === null) ? '' : String(v); }
  function toggleClass(el, name, on) { if (el) el.classList.toggle(name, !!on); }
  function isEmpty(v) { return v === undefined || v === null || v === ''; }

  function fmtClock(ts) {
    if (!ts) return '—';
    try { return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }); } catch (e) { return new Date(ts).toLocaleString(); }
  }
  function fmtDateTime(ts) {
    if (!ts) return '—';
    try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return new Date(ts).toLocaleString(); }
  }
  function duration(ms) {
    if (!ms || ms < 0) return '—';
    var s = Math.floor(ms / 1000);
    if (s < 60) return s + ' 秒';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
    var h = Math.floor(m / 60);
    return h + ' 小时 ' + (m % 60) + ' 分';
  }
  function midTrunc(s, max) {
    s = String(s || '');
    if (s.length <= max) return s;
    var head = Math.ceil((max - 1) / 2);
    var tail = Math.floor((max - 1) / 2);
    return s.slice(0, head) + '…' + s.slice(s.length - tail);
  }
  function maskToken(t) { return t.slice(0, 6) + '••••••••••••' + t.slice(-4); }

  /* ---------- feedback ---------- */
  function toast(msg, kind) {
    var box = $('toasts');
    if (!box) return;
    var el = document.createElement('div');
    el.className = 'toast ' + (kind || 'info');
    el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    var span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'toast-x';
    x.setAttribute('aria-label', '关闭提示');
    x.textContent = '×';
    x.addEventListener('click', function () { if (el.parentNode) el.parentNode.removeChild(el); });
    el.appendChild(x);
    box.appendChild(el);
    while (box.children.length > 4) box.removeChild(box.firstChild);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 220);
    }, kind === 'err' ? 7000 : 3600);
  }

  function notice(msg, kind) {
    var el = $('notice');
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.className = 'notice ' + (kind || 'info');
    el.textContent = msg;
  }

  function confirmDialog(opts) {
    return new Promise(function (resolve) {
      var dlg = $('confirmDialog');
      if (!dlg || typeof dlg.showModal !== 'function') { resolve(window.confirm(opts.body || opts.title)); return; }
      var ok = $('dlgConfirm');
      var cancel = $('dlgCancel');
      $('dlgTitle').textContent = opts.title || '确认';
      $('dlgBody').textContent = opts.body || '';
      ok.textContent = opts.confirmLabel || '确认';
      ok.className = 'btn ' + (opts.danger ? 'danger' : 'primary');
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        ok.removeEventListener('click', onOk);
        cancel.removeEventListener('click', onCancel);
        dlg.removeEventListener('cancel', onCancel);
        try { if (dlg.open) dlg.close(); } catch (e) { /* ignore */ }
        resolve(value);
      }
      function onOk() { finish(true); }
      function onCancel() { finish(false); }
      ok.addEventListener('click', onOk);
      cancel.addEventListener('click', onCancel);
      dlg.addEventListener('cancel', onCancel);
      try { dlg.showModal(); ok.focus(); } catch (e) { finish(window.confirm(opts.body || opts.title)); }
    });
  }

  /* ---------- api ---------- */
  function request(path, opts) {
    opts = opts || {};
    var headers = { 'x-localmcp-admin': TOKEN };
    if (opts.body) headers['content-type'] = 'application/json';
    return fetch(path, { method: opts.method || 'GET', headers: headers, body: opts.body || undefined, cache: 'no-store' })
      .then(function (res) {
        return res.text().then(function (raw) {
          var json = null;
          try { json = JSON.parse(raw); } catch (e) { json = null; }
          if (!res.ok || !json || json.ok === false) {
            var detail = json && json.error ? (json.error.code + '：' + json.error.message) : ('HTTP ' + res.status);
            var err = new Error(detail);
            err.status = res.status;
            throw err;
          }
          return json;
        });
      });
  }

  /* ---------- copy ---------- */
  function fallbackCopy(val) {
    try {
      var ta = document.createElement('textarea');
      ta.value = val;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }
  function copyValue(val, btn) {
    var labelEl = btn ? btn.querySelector('.btn-label') : null;
    var original = labelEl ? labelEl.textContent : '';
    function done(ok) {
      if (labelEl) {
        labelEl.textContent = ok ? '已复制' : '复制失败';
        toggleClass(btn, 'copied', ok);
        setTimeout(function () { labelEl.textContent = original; toggleClass(btn, 'copied', false); }, 1400);
      }
      // The button label already confirms success; only failures need a toast.
      if (!ok) toast('复制失败，请手动复制', 'err');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(val).then(function () { done(true); }, function () { done(fallbackCopy(val)); });
    } else {
      done(fallbackCopy(val));
    }
  }

  /* ---------- tabs ---------- */
  function activateTab(name, focus) {
    state.tab = name;
    var tabs = document.querySelectorAll('[role="tab"]');
    Array.prototype.forEach.call(tabs, function (t) {
      var on = t.getAttribute('data-tab') === name;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      if (on && focus) t.focus();
    });
    var panels = document.querySelectorAll('[role="tabpanel"]');
    Array.prototype.forEach.call(panels, function (p) { p.hidden = p.getAttribute('data-panel') !== name; });
    try { sessionStorage.setItem('localmcp.tab', name); } catch (e) { /* ignore */ }
  }
  function initTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'));
    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () { activateTab(tab.getAttribute('data-tab'), false); });
      tab.addEventListener('keydown', function (e) {
        var idx = null;
        if (e.key === 'ArrowRight') idx = (i + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') idx = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') idx = 0;
        else if (e.key === 'End') idx = tabs.length - 1;
        if (idx === null) return;
        e.preventDefault();
        activateTab(tabs[idx].getAttribute('data-tab'), true);
      });
    });
    var saved = null;
    try {
      var m = /(?:^|[#&])tab=(overview|access|activity)/.exec(location.hash || '');
      if (m) saved = m[1];
    } catch (e) { saved = null; }
    if (!saved) { try { saved = sessionStorage.getItem('localmcp.tab'); } catch (e) { saved = null; } }
    if (saved) activateTab(saved, false);
  }

  /* ---------- render ---------- */
  function setPill(el, text, kind, busy) {
    if (!el) return;
    el.textContent = text;
    el.className = 'pill ' + kind + (busy ? ' busy' : '');
  }
  function providerLabel(t) {
    if (!t) return '—';
    if (t.provider === 'localhost.run' || t.mode === 'ssh') return 'localhost.run（SSH 隧道）';
    if (t.mode === 'named') return 'Cloudflare Named Tunnel';
    if (t.provider === 'cloudflared' || t.mode === 'quick') return 'Cloudflare Quick Tunnel';
    return t.provider || '—';
  }
  function tunnelState(t) {
    if (!t || t.enabled === false) return { label: '未启用', kind: 'muted', busy: false };
    var label = STATE_LABEL[t.state] || t.state || '未知';
    var kind = t.state === 'connected' ? 'ok' : ((t.state === 'connecting' || t.state === 'reconnecting') ? 'warn' : 'muted');
    return { label: label, kind: kind, busy: t.state === 'connecting' || t.state === 'reconnecting' };
  }

  function renderHero(st) {
    var tunnel = st.tunnel || {};
    var ts = tunnelState(tunnel);
    setPill($('connBadge'), '隧道' + ts.label, ts.kind, ts.busy);

    var pub = tunnel.publicMcpUrl || '';
    setValue('publicMcpUrl', pub);
    $('publicMcpUrl').placeholder = tunnel.enabled === false ? '未启用内置隧道' : '隧道未连接…';
    $('btnCopyPublic').disabled = !pub;
    var provEl = $('publicProvider');
    if (provEl) {
      provEl.textContent = tunnel.enabled === false ? '' : providerLabel(tunnel);
      provEl.hidden = tunnel.enabled === false;
    }
    // State-only hint: the "how to connect" steps above already cover the happy path.
    var hint = '';
    if (tunnel.enabled === false) hint = '请用你自己的公网地址。';
    else if (tunnel.state === 'reconnecting') hint = '隧道重连中，地址会变，出现后请更新到连接器里。';
    else if (tunnel.state === 'connecting') hint = '正在建立隧道…';
    else if (tunnel.state !== 'connected') hint = '隧道不可用，稍后自动重试。';
    setText('publicHint', hint);
    $('publicHint').hidden = !hint;

    setText('factWorkspace', midTrunc(st.workspaceRoot, 34));
    $('factWorkspace').title = st.workspaceRoot || '';
    setText('factMode', MODE_LABEL[st.mode] || st.mode);
    var sandboxOff = st.sandboxEnabled === false;
    var sensitiveOff = st.sensitiveFilter === false;
    setText('factProtection', (sandboxOff ? '沙箱关' : '沙箱开') + ' · ' + (sensitiveOff ? '敏感关' : '敏感开'));
    setText('factUptime', tunnel.state === 'connected' && tunnel.connectedSince ? duration(Date.now() - tunnel.connectedSince) : (tunnel.enabled === false ? '—' : '未连接'));

    var warns = [];
    if (sandboxOff) warns.push('路径沙箱已关闭，文件工具可以访问任意本机路径');
    if (sensitiveOff) warns.push('敏感过滤已关闭，.env、私钥和状态目录里的令牌都能被读到');
    if (st.mode === 'full') warns.push('完整模式，已连接的 AI 可以执行命令');
    var box = $('heroWarn');
    box.hidden = warns.length === 0;
    if (warns.length) {
      var list = $('heroWarnList');
      list.textContent = '';
      warns.forEach(function (w) { var li = document.createElement('li'); li.textContent = w; list.appendChild(li); });
      $('btnRestoreProtection').hidden = !(sandboxOff || sensitiveOff);
    }
  }

  function renderConnection(st) {
    var tunnel = st.tunnel || {};
    setValue('localMcpUrl', st.localMcpUrl);
    setValue('oauthUrl', tunnel.publicMcpUrl ? tunnel.protectedResourceUrl : st.oauthDiscoveryUrl);
    if (st.ownerToken) setValue('tokenValue', state.showToken ? st.ownerToken : maskToken(st.ownerToken));
    else setValue('tokenValue', '');
    $('btnCopyToken').disabled = !st.ownerToken;
    $('btnToggleToken').disabled = !st.ownerToken;
    $('btnToggleTokenLabel').textContent = state.showToken ? '隐藏' : '显示';
    setText('tokenHint', st.ownerToken
      ? (state.showToken ? '完整令牌已显示，30 秒后自动隐藏。' : '只显示首尾，复制的是完整令牌。不要分享。')
      : '未启用鉴权。');
  }

  function renderTunnel(st) {
    var tunnel = st.tunnel || {};
    var ts = tunnelState(tunnel);
    setPill($('tunnelBadge'), ts.label, ts.kind, ts.busy);
    setText('tunnelProvider', tunnel.enabled === false ? '未启用' : providerLabel(tunnel));
    setText('reconnectCount', tunnel.reconnectCount == null ? 0 : tunnel.reconnectCount);
    setText('consecutiveFailures', tunnel.consecutiveFailures == null ? 0 : tunnel.consecutiveFailures);
    var nr = '—';
    if (tunnel.nextRetryAt) nr = '约 ' + Math.max(0, Math.ceil((tunnel.nextRetryAt - Date.now()) / 1000)) + ' 秒后';
    setText('nextRetry', nr);
    setText('tunnelError', tunnel.lastError);
    var fb = '';
    if (tunnel.fallbackFrom && tunnel.fallbackFrom.length) {
      fb = tunnel.fallbackFrom.map(function (x) { return x.provider + '：' + String(x.error || '').slice(0, 160); }).join('  |  ');
    }
    setText('tunnelFallback', fb);
    setText('connectedSince', fmtDateTime(tunnel.connectedSince));
    setText('lastDisconnectAt', fmtDateTime(tunnel.lastDisconnectAt));

    var btn = $('btnReconnect');
    btn.disabled = tunnel.enabled === false || tunnel.state === 'stopped' || ts.busy;
    btn.textContent = ts.busy ? '重连中…' : '立即重连';

    var logs = (tunnel.recentLogs || []).slice(-200).join('\\n');
    var logEl = $('tunnelLogs');
    var atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 24;
    logEl.textContent = logs || '（暂无隧道日志）';
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
  }

  function renderProtection(st) {
    var sandboxOn = st.sandboxEnabled !== false;
    var sensitiveOn = st.sensitiveFilter !== false;
    var sw1 = $('swSandbox');
    var sw2 = $('swSensitive');
    sw1.setAttribute('aria-checked', sandboxOn ? 'true' : 'false');
    sw2.setAttribute('aria-checked', sensitiveOn ? 'true' : 'false');
    var s1 = $('swSandboxState');
    s1.textContent = sandboxOn ? '已开启' : '已关闭';
    s1.className = 'state ' + (sandboxOn ? 'on' : 'off');
    var s2 = $('swSensitiveState');
    s2.textContent = sensitiveOn ? '已开启' : '已关闭';
    s2.className = 'state ' + (sensitiveOn ? 'on' : 'off');
  }

  function renderModes(st) {
    var cards = document.querySelectorAll('.mode-card');
    Array.prototype.forEach.call(cards, function (card) {
      var on = card.getAttribute('data-mode') === st.mode;
      card.setAttribute('aria-checked', on ? 'true' : 'false');
      card.disabled = state.modeBusy;
      var cur = card.querySelector('.cur');
      if (cur) cur.textContent = on ? '当前' : '';
    });
  }

  function renderWorkspace(st) {
    var curEl = $('workspaceCurrent');
    var defEl = $('workspaceDefault');
    if (curEl) { curEl.textContent = midTrunc(st.workspaceRoot, 52); curEl.title = st.workspaceRoot || ''; }
    if (defEl) { defEl.textContent = midTrunc(st.defaultWorkspaceRoot, 52); defEl.title = st.defaultWorkspaceRoot || ''; }
    var input = $('workspaceInput');
    if (document.activeElement !== input && !state.wsDirty) input.value = st.workspaceRoot || '';
    $('btnSetWorkspace').disabled = state.wsBusy;
    $('btnResetWorkspace').disabled = state.wsBusy || !st.defaultWorkspaceRoot || st.defaultWorkspaceRoot === st.workspaceRoot;
  }

  function renderTools(st) {
    var box = $('toolList');
    box.textContent = '';
    var available = {};
    (st.tools || []).forEach(function (n) { available[n] = true; });
    setText('toolCount', (st.tools || []).length + ' / ' + Object.keys(TOOL_META).length + ' 可用');
    TOOL_GROUPS.forEach(function (g) {
      var sec = document.createElement('div');
      sec.className = 'tool-group';
      var head = document.createElement('div');
      head.className = 'tool-group-head';
      var title = document.createElement('span');
      title.textContent = g.title;
      var note = document.createElement('span');
      note.className = 'faint';
      note.textContent = g.note;
      head.appendChild(title);
      head.appendChild(note);
      sec.appendChild(head);
      var ul = document.createElement('ul');
      ul.className = 'tool-items';
      Object.keys(TOOL_META).filter(function (k) { return TOOL_META[k].group === g.key; }).forEach(function (name) {
        var meta = TOOL_META[name];
        var on = !!available[name];
        var li = document.createElement('li');
        li.className = 'tool-item' + (on ? '' : ' off');
        var code = document.createElement('code');
        code.textContent = name;
        var label = document.createElement('span');
        label.className = 'tool-label';
        label.textContent = meta.label;
        var desc = document.createElement('span');
        desc.className = 'tool-desc';
        desc.textContent = on ? meta.desc : '当前模式不可用';
        li.appendChild(code);
        li.appendChild(label);
        li.appendChild(desc);
        ul.appendChild(li);
      });
      sec.appendChild(ul);
      box.appendChild(sec);
    });
  }

  function renderAudit(entries) {
    state.audit = entries || [];
    setText('auditCount', state.audit.length);
    var list = $('auditList');
    list.textContent = '';
    var rows = state.audit.filter(function (e) {
      if (state.filter === 'ok') return !!e.ok;
      if (state.filter === 'fail') return !e.ok;
      return true;
    });
    if (!rows.length) {
      var empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = state.audit.length ? '当前筛选下没有记录' : '还没有调用记录。';
      list.appendChild(empty);
      return;
    }
    rows.forEach(function (e) {
      var item = document.createElement('div');
      item.className = 'audit-item';
      var head = document.createElement('div');
      head.className = 'audit-head';
      var time = document.createElement('span');
      time.className = 'audit-time';
      time.textContent = fmtClock(e.ts);
      var tool = document.createElement('code');
      tool.className = 'audit-tool';
      tool.textContent = e.tool || '?';
      var status = document.createElement('span');
      status.className = 'audit-status ' + (e.ok ? 'ok' : 'fail');
      status.textContent = e.ok ? '成功' : ('失败' + (e.errorCode ? ' · ' + e.errorCode : ''));
      var dur = document.createElement('span');
      dur.className = 'audit-dur';
      dur.textContent = (e.durationMs == null ? '?' : e.durationMs) + ' ms';
      head.appendChild(time);
      head.appendChild(tool);
      head.appendChild(status);
      head.appendChild(dur);
      item.appendChild(head);
      if (e.argsSummary) {
        var args = document.createElement('div');
        args.className = 'audit-args';
        args.textContent = e.argsSummary;
        item.appendChild(args);
      }
      if (e.diffPreview || e.errorMessage) {
        var det = document.createElement('details');
        det.className = 'audit-detail';
        var sum = document.createElement('summary');
        sum.textContent = e.diffPreview ? '查看改动预览' : '查看错误信息';
        var pre = document.createElement('pre');
        pre.className = 'diff';
        pre.textContent = e.diffPreview || e.errorMessage;
        det.appendChild(sum);
        det.appendChild(pre);
        item.appendChild(det);
      }
      list.appendChild(item);
    });
  }

  function render(st) {
    state.status = st;
    state.lastOk = Date.now();
    setText('versionChip', st.version ? 'v' + st.version : '—');
    setText('footVersion', st.version ? 'v' + st.version : '');
    setText('footStateDir', st.stateDir);
    $('live').classList.remove('off');
    setText('liveText', '实时');
    renderHero(st);
    renderConnection(st);
    renderTunnel(st);
    renderProtection(st);
    renderModes(st);
    renderWorkspace(st);
    renderTools(st);
  }

  /* ---------- polling ---------- */
  function setStopped(msg) {
    state.stopped = true;
    $('live').classList.add('off');
    setText('liveText', '已暂停');
    notice(msg, 'err');
  }
  function refreshStatus() {
    if (!TOKEN || state.stopped || state.statusInFlight) return;
    state.statusInFlight = true;
    request('/api/status').then(function (res) {
      notice('');
      render(res.data);
    }).catch(function (err) {
      if (err && err.status === 401) { setStopped('管理令牌无效。请用终端里打印的完整链接重新打开。'); return; }
      if (err && err.status === 404) { setStopped('面板接口不可用。请在本机用终端打印的链接打开。'); return; }
      notice('无法获取状态：' + err.message + '（会自动重试）', 'warn');
    }).then(function () { state.statusInFlight = false; });
  }
  function refreshAudit() {
    if (!TOKEN || state.stopped || state.auditInFlight) return;
    state.auditInFlight = true;
    request('/api/audit?limit=40').then(function (res) { renderAudit(res.data.entries); })
      .catch(function () { /* status polling surfaces auth errors */ })
      .then(function () { state.auditInFlight = false; });
  }

  /* ---------- actions ---------- */
  function toggleProtection(which) {
    var st = state.status;
    if (!st) return;
    var turnOn = which === 'sandbox' ? st.sandboxEnabled === false : st.sensitiveFilter === false;
    var body = which === 'sandbox' ? { sandbox: turnOn } : { sensitiveFilter: turnOn };
    var name = which === 'sandbox' ? '路径沙箱' : '敏感路径过滤';
    function run() {
      return request('/api/protection', { method: 'POST', body: JSON.stringify(body) }).then(function () {
        toast(name + '已' + (turnOn ? '开启' : '关闭'), turnOn ? 'ok' : 'warn');
        refreshStatus();
      }).catch(function (err) { toast('切换失败：' + err.message, 'err'); refreshStatus(); });
    }
    if (turnOn) { run(); return; }
    confirmDialog({
      title: '关闭' + name + '？',
      body: which === 'sandbox'
        ? '关闭后文件工具可以访问任意本机路径。敏感路径过滤不受影响。'
        : '关闭后，已连接的 AI 能读到 .env、私钥，以及状态目录里的 Owner Token、OAuth 数据和管理令牌。',
      confirmLabel: '关闭保护',
      danger: true
    }).then(function (ok) { if (ok) run(); else refreshStatus(); });
  }

  function restoreProtection() {
    request('/api/protection', { method: 'POST', body: JSON.stringify({ sandbox: true, sensitiveFilter: true }) }).then(function () {
      toast('已恢复全部保护', 'ok');
      refreshStatus();
    }).catch(function (err) { toast('恢复失败：' + err.message, 'err'); refreshStatus(); });
  }

  function setMode(target) {
    var st = state.status;
    if (!st || state.modeBusy || st.mode === target) return;
    function run() {
      state.modeBusy = true;
      renderModes(st);
      request('/api/mode', { method: 'POST', body: JSON.stringify({ mode: target }) }).then(function () {
        toast('权限模式已切换为「' + (MODE_LABEL[target] || target) + '」', target === 'full' ? 'warn' : 'ok');
      }).catch(function (err) { toast('切换失败：' + err.message, 'err'); }).then(function () {
        state.modeBusy = false;
        refreshStatus();
      });
    }
    if (target === 'full') {
      confirmDialog({
        title: '切换到完整模式？',
        body: '已连接的 AI 将能以你的身份执行任意命令。工作目录限制在工作区内，但命令本身没有沙箱。',
        confirmLabel: '开启完整模式',
        danger: true
      }).then(function (ok) { if (ok) run(); });
      return;
    }
    run();
  }

  function applyWorkspace(targetPath) {
    if (state.wsBusy) return;
    var next = String(targetPath || '').trim();
    var errEl = $('wsError');
    if (!next) { errEl.hidden = false; errEl.textContent = '请输入新的工作区路径。'; return; }
    errEl.hidden = true;
    state.wsBusy = true;
    state.wsDirty = false;
    $('btnSetWorkspace').disabled = true;
    $('btnResetWorkspace').disabled = true;
    request('/api/workspace', { method: 'POST', body: JSON.stringify({ workspace: next }) }).then(function (res) {
      var ws = res.data && res.data.workspaceRoot ? res.data.workspaceRoot : next;
      $('workspaceInput').value = ws;
      toast('工作区已切换', 'ok');
      refreshStatus();
      refreshAudit();
    }).catch(function (err) {
      errEl.hidden = false;
      errEl.textContent = '切换失败：' + err.message;
    }).then(function () {
      state.wsBusy = false;
      refreshStatus();
    });
  }

  function bind() {
    $('btnTheme').addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      var next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('localmcp.theme', next); } catch (e) { /* ignore */ }
      // Theme change is self-evident; no toast.
    });
    $('btnRefreshTop').addEventListener('click', function () { refreshStatus(); refreshAudit(); });

    Array.prototype.forEach.call(document.querySelectorAll('[data-copy]'), function (btn) {
      btn.addEventListener('click', function () {
        var el = $(btn.getAttribute('data-copy'));
        if (!el) return;
        var val = el.value !== undefined && el.tagName === 'INPUT' ? el.value : el.textContent;
        if (isEmpty(val)) { toast('没有可复制的内容', 'warn'); return; }
        copyValue(val, btn);
      });
    });
    // Owner Token is masked in the input while hidden, so copy the real value from state.
    Array.prototype.forEach.call(document.querySelectorAll('[data-copy-token]'), function (btn) {
      btn.addEventListener('click', function () {
        var val = state.status && state.status.ownerToken;
        if (isEmpty(val)) { toast('没有可复制的内容', 'warn'); return; }
        copyValue(val, btn);
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll('.url-input, .field-row input[readonly]'), function (input) {
      input.addEventListener('focus', function () { try { input.select(); } catch (e) { /* ignore */ } });
      input.addEventListener('click', function () { try { input.select(); } catch (e) { /* ignore */ } });
    });

    $('btnToggleToken').addEventListener('click', function () {
      state.showToken = !state.showToken;
      if (state.tokenTimer) { clearTimeout(state.tokenTimer); state.tokenTimer = null; }
      if (state.status) renderConnection(state.status);
      if (state.showToken) {
        state.tokenTimer = setTimeout(function () {
          state.showToken = false;
          if (state.status) renderConnection(state.status);
        }, 30000);
      }
    });

    $('btnReconnect').addEventListener('click', function () {
      var btn = this;
      btn.disabled = true;
      request('/api/tunnel/reconnect', { method: 'POST', body: '{}' }).then(function () {
        toast('已请求重连', 'info');
        refreshStatus();
      }).catch(function (err) { toast('重连请求失败：' + err.message, 'err'); refreshStatus(); });
    });

    $('swSandbox').addEventListener('click', function () { toggleProtection('sandbox'); });
    $('swSensitive').addEventListener('click', function () { toggleProtection('sensitive'); });
    $('btnRestoreProtection').addEventListener('click', restoreProtection);

    $('btnRevokeOAuth').addEventListener('click', function () {
      confirmDialog({
        title: '吊销全部 OAuth 授权？',
        body: '已授权的客户端和令牌都会被清空，这些 AI 需要重新授权。Owner Token 不受影响。',
        confirmLabel: '吊销全部',
        danger: true
      }).then(function (ok) {
        if (!ok) return;
        request('/api/oauth/revoke-all', { method: 'POST', body: '{}' }).then(function (res) {
          var r = (res.data && res.data.revoked) || {};
          toast('已吊销 ' + (r.clients || 0) + ' 个客户端、' + (r.accessTokens || 0) + ' 个访问令牌', 'ok');
          refreshStatus();
        }).catch(function (err) { toast('吊销失败：' + err.message, 'err'); });
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll('.mode-card'), function (card) {
      card.addEventListener('click', function () { setMode(card.getAttribute('data-mode')); });
    });

    $('workspaceInput').addEventListener('input', function () { state.wsDirty = true; $('wsError').hidden = true; });
    $('workspaceInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); applyWorkspace(this.value); } });
    $('btnSetWorkspace').addEventListener('click', function () { applyWorkspace($('workspaceInput').value); });
    $('btnResetWorkspace').addEventListener('click', function () {
      var def = state.status && state.status.defaultWorkspaceRoot;
      if (!def) return;
      $('workspaceInput').value = def;
      applyWorkspace(def);
    });

    Array.prototype.forEach.call(document.querySelectorAll('.seg-btn'), function (btn) {
      btn.addEventListener('click', function () {
        state.filter = btn.getAttribute('data-filter');
        Array.prototype.forEach.call(document.querySelectorAll('.seg-btn'), function (b) { b.classList.toggle('on', b === btn); });
        renderAudit(state.audit);
      });
    });
  }

  /* ---------- boot ---------- */
  if (!TOKEN) {
    document.body.classList.add('locked');
    $('locked').hidden = false;
    setPill($('connBadge'), '未授权', 'err', false);
    $('live').classList.add('off');
    setText('liveText', '未连接');
    return;
  }
  bind();
  initTabs();
  refreshStatus();
  refreshAudit();
  setInterval(function () { if (!document.hidden) refreshStatus(); }, POLL_STATUS_MS);
  setInterval(function () { if (!document.hidden) refreshAudit(); }, POLL_AUDIT_MS);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { refreshStatus(); refreshAudit(); } });
})();
</script>
</body>
</html>`;
}
