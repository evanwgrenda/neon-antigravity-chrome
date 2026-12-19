# Antigravity Chrome Rules

When operating the user's live Google Chrome browser via the `antigravity-chrome` MCP tools, always follow these rules:

1. **Check session health first**: Call `chrome_status` before starting a live Chrome workflow to verify bridge/extension connectivity, pause state, active tab, any open `pendingDialog`, and safety settings.
2. **Perceive before acting**: Use `chrome_read_page` or `chrome_find` (supporting Shadow DOM and iframe `f<frameId>_ref_<N>` refs) before calling `chrome_click`, `chrome_type`, `chrome_hover`, `chrome_drag`, or `chrome_form_input`. For icon-heavy, canvas, or poorly labeled UIs, use `chrome_screenshot({ annotate: true })` to inspect numbered Set-of-Mark `ref_N` overlays. Re-read after navigation or DOM changes instead of reusing stale refs.
3. **Prefer the fast path**:
   - Use direct `text` or `selector` targeting on `chrome_click`, `chrome_type`, `chrome_hover`, and `chrome_form_input` when the visible target is unambiguous (single-hop `method: "auto"` DOM dispatch skips cold debugger attach), and pass `readPage: true` on action or navigation calls when you need the updated tree immediately.
   - Batch predictable multi-step UI sequences in one `chrome_batch` call instead of separate round-trips.
   - Pass `viewportOnly: true` on `chrome_read_page` for large SPAs (feeds, dashboards, LinkedIn).
   - Keep default `format: "jpeg"` for `chrome_screenshot` (pass `"png"` only when lossless pixels are required) and default `waitUntil: "domcontentloaded"` for `chrome_navigate`.
4. **Require explicit user confirmation or human handoff for sensitive steps**: Never enter passwords, MFA codes, API keys, or payment details — instead call `chrome_request_handoff` so the user completes login/2FA/passkeys/CAPTCHAs/payments directly and clicks Continue. Never upload local files (`chrome_upload_file`), accept destructive dialogs (`chrome_handle_dialog`), or click final submit/purchase/delete/send controls without explicit approval.
5. **Respect user safety controls immediately**: If any tool returns `PAUSED_BY_USER`, `TAB_NOT_LENT`, `DOMAIN_BLOCKED`, `RESTRICTED_URL`, or `USER_DENIED_ACTION`, stop immediately and inform the user (for `TAB_NOT_LENT`, ask them to click **Lend Tab** in the extension popup). Never retry in a loop or circumvent a blocklist, pause state, or denial.
6. **Protect secrets and private data**: Never echo, log, or exfiltrate credentials, cookies, bearer tokens, response bodies (`includeBody: true`), or private browsing history/bookmarks data. Keep `chrome_javascript` minimal and avoid mutating page state unless requested.
7. **Keep user tabs tidy**: Prefer creating agent tabs in the Antigravity tab group (`inAntigravityGroup: true`), and call `chrome_emulate({ preset: "reset" })` when finished testing mobile/responsive layouts.
