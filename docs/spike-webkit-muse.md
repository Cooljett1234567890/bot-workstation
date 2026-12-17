# Spike: does muse.ai work inside Tauri's WebKitGTK webview?

Answer: **no, not as an embedded page.** Not a Tauri or WebKitGTK defect — muse.ai is
now Meta's agent and refuses this environment.

## What was tested

A real WebKit2GTK 4.1 **2.54.3** window (the same webview engine Tauri uses, on this
Hyprland/Wayland session), loading pages and reading the DOM back:

| Target | Result |
|---|---|
| `https://example.com` | renders: title "Example Domain", 917 chars, no error |
| `https://muse.ai` | `title: "Redirecting..."`, lands on `https://www.facebook.com/aymh/redirect-cycle/?t=6&rcs=…`, `bodyLen: 0` |
| `https://muse.ai` + desktop Chrome UA | same redirect cycle |
| `https://www.facebook.com/aymh/redirect-cycle/` | empty body (9 chars) — the cycle does not resolve |

## Why

`curl -I https://muse.ai` shows the response is served from Meta infrastructure:

```
content-security-policy: default-src 'self' … *.facebook.com *.instagram.com *.meta.ai
connect-src … wss://gateway.meta.ai …
form-action … https://accountscenter.meta.com https://auth.meta.com …
permissions-policy: … publickey-credentials-get=(self) …
```

So muse.ai is an authenticated Meta app that requires passkeys/WebAuthn and the
Accounts Center flow. WebKitGTK has no such credentials stored, so it gets bounced
into a redirect cycle. Spoofing a Chrome UA does not change the outcome.

JS feature support in this webview is otherwise fine (`fetch`, `WebSocket`,
`ResizeObserver`, `IntersectionObserver`, `customElements`, `<dialog>` all present),
which is why the app's own UI renders correctly in it.

## Decision (the fallback the brief allows)

* Web bots stay a first-class bot type, but their pane shows **what the site actually
  does** and offers **"Open in a dedicated browser profile"** — a separate Chromium
  profile directory per web bot, launched from the tile, so the login persists and
  nothing is scraped or injected.
* If a page *does* render in WebKitGTK (most sites do), the embedded pane is used.
* The app is **not** moved to Electron. Nothing about this affects the chat UI, which
  was verified rendering in the same webview.
* The council's Haley seat therefore drives Muse in that dedicated profile over CDP
  (Puppeteer-core semantics, never Playwright), stops at a login wall/CAPTCHA, and is
  marked unavailable rather than silently scored when Muse refuses.
