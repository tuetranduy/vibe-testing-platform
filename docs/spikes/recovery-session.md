# Spike: injecting a Playwright session into Browser Use 1.0.6

**Verdict: GO.** Cookies (including HttpOnly) and `localStorage` from a Playwright `storageState()` can be injected into a
Browser Use 1.0.6 `Browser` over CDP before the agent runs, and the site honors them. Verified in two modes: the local
venv against `http://localhost:4000`, and the real agent image in proxy mode (internal network + per-job egress proxy)
against `http://demo-shop:4000`. No LLM or `agent.run` was used.

## What was run

1. Demo shop already up (compose, port 4000, server-side sessions, `sid` cookie is `HttpOnly; SameSite=Lax`).
2. Playwright (`playwright-core`): add Pixel 11 to cart, open `/cart`, set `localStorage['spike-key']`, dump `storageState()`.
   Result: one cookie `sid` (`httpOnly: true`, `sameSite: "Lax"`, `expires: -1`, `secure: false`) plus one localStorage entry.
3. `spikes/recovery-session/inject.py` (throwaway, uncommitted): start `Browser('chromium', headless=True, allowed_domains=[host(:port)])`,
   inject, navigate to `/cart`, read the page via CDP.
4. Local mode: `apps/browser-use-discovery/.venv/bin/python inject.py state.json http://localhost:4000 [--no-inject]`.
5. Container mode: image `vtp-browser-use-discovery:1.0.6`, hardened like `docker_args` (read-only, cap-drop ALL, user 10001,
   `--network` = a throwaway `--internal` network named `vtp-discovery-targets-spike`), demo shop attached to that network with alias
   `demo-shop`, a `discovery_service.egress_proxy` container (`EGRESS_ALLOW=demo-shop:4000`, alias `egress-proxy`), and the agent
   container using `BH_CHROME_PATH=/app/bin/chromium-proxied`, `VTP_PROXY_SERVER=http://egress-proxy:3128`. I ran the script by
   mounting it read-only with `--entrypoint sh`, no product code changed. The throwaway proxy container and network were removed and
   the demo shop disconnected afterwards. Deviation: I started the proxy and agent containers by hand, not through `launcher.py`.

## Evidence

| Mode | Injected | Cart page text | `localStorage['spike-key']` | Cookie jar |
|---|---|---|---|---|
| local | yes | `Pixel 11 — Qty 1 — $899.00`, `Total: $899.00` | `spike-value` | `sid`, HttpOnly, Lax |
| local | no (control) | `Your cart is empty` | `null` | new `sid` issued by server |
| container, proxy mode | yes | `Pixel 11 — Qty 1 — $899.00`, `Total: $899.00` | `spike-value` | `sid` on `demo-shop`, HttpOnly, Lax |
| container, proxy mode | no (control) | `Your cart is empty` | `null` | new `sid` issued by server |

`document.cookie` was empty in every run, which confirms the session cookie is HttpOnly and was still honored by the server
(the cart came from server-side session state).

## Working calls

`browser._cdp()` is a private helper: `functools.partial(_daemon_cdp, daemon_name)`, called as `cdp(method, session_id=None, **params)`
(synchronous; wrap in `asyncio.to_thread` in async code). There is no public CDP accessor in 1.0.6, and `storage_state` is rejected by
`Browser(...)`. Task 3 must depend on this private name (pin Browser Use 1.0.6, add a test that fails if it disappears).

```python
await browser.start()
cdp = browser._cdp()
page = next(t for t in cdp('Target.getTargets')['targetInfos'] if t['type'] == 'page')
sid = cdp('Target.attachToTarget', targetId=page['targetId'], flatten=True)['sessionId']

# 1. cookies: browser-wide, no session needed
cdp('Storage.setCookies', cookies=[{
    'name', 'value', 'domain', 'path', 'httpOnly', 'secure',
    'sameSite': 'Lax'|'Strict'|'None',          # omit if absent
    'expires': <epoch seconds>,                 # OMIT when Playwright gives -1 (session cookie)
}])
# 2. localStorage: needs a document on the origin first
cdp('Page.enable', session_id=sid)
cdp('Page.navigate', session_id=sid, url=origin + '/robots.txt')   # any same-origin URL; I waited 1s
cdp('Runtime.evaluate', session_id=sid, expression='localStorage.setItem("k","v")')   # json.dumps the strings
# 3. open the real page
cdp('Page.navigate', session_id=sid, url=checkout_url)
```

## Field mappings and gotchas

- Playwright cookie to CDP `Network.CookieParam`: `name, value, domain, path, httpOnly, secure, sameSite` pass through unchanged
  (Playwright's `Strict|Lax|None` equals CDP's). `expires: -1` must be dropped (it means a session cookie); a positive value is epoch
  seconds in both. I did not test a persistent cookie with a real expiry or `sameSite: None` with `secure: true`.
- Cookie `domain` must match the host the browser will visit. In container mode the fixture host differs (`demo-shop` vs `localhost`),
  so the script rewrites domain and origin to the target host. Task 3 should filter to the target host and use the host Browser Use is given.
- `Storage.setCookies` is browser-wide, so filter to the target host before sending (Task 3 requirement already).
- `allowed_domains=[host:port]` did not block the injection navigation (`/robots.txt` and `/cart` on the same origin); the guard only
  affects navigation to other hosts. The egress proxy logged a few `egress.blocked` events (`connect_denied`, `not_allowlisted`) from
  Chromium background traffic; they did not affect results.
- Not tested: sessionStorage, IndexedDB, multiple origins, live HTTPS sites (inspecting proxy), and an agent actually continuing via `agent.run`.
  A server that binds sessions to IP or user agent may reject an injected session.
