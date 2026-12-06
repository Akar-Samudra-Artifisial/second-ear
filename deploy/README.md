# Deploy: rootless podman + nginx + Cloudflare

Path: Cloudflare (proxied) → nginx `:443` → `127.0.0.1:3100` → container `second-ear`.
Public host: `second-ear.bayutrisnapati.my.id`. Server layout: `~/second-ear/src` (source),
`~/second-ear/second-ear.env` (non-secret config), `~/second-ear/data` (kill switch flag).
Replace `<user>@<server>` and `<… secret item>` with your own values.

## 1. Source (from your Mac; the server has no git) and image

```bash
cd second-ear
COPYFILE_DISABLE=1 tar czf - --exclude node_modules --exclude .env --exclude .git --exclude .second-ear-disabled . \
  | ssh <user>@<server> 'mkdir -p ~/second-ear/src && tar xzf - -C ~/second-ear/src'
```

`COPYFILE_DISABLE=1` stops macOS tar from adding `._*` metadata files.

On the server:

```bash
cd ~/second-ear/src && podman build -t localhost/second-ear:latest .
```

## 2. Secrets (run on your Mac; values are never printed)

```bash
secret get '<Twilio auth token secret item>' | ssh <user>@<server> 'podman secret create second-ear-twilio-token -'
secret get '<Anthropic API key secret item>' | ssh <user>@<server> 'podman secret create second-ear-anthropic-key -'
secret get '<Twilio API key secret item>' | ssh <user>@<server> 'podman secret create second-ear-twilio-api-secret -'   # see §8
```

To rotate: `podman secret rm <name>`, create again, then restart the service.

## 3. Config and service (server)

```bash
mkdir -p ~/second-ear/data && chmod 755 ~/second-ear/data
mkdir -p ~/.config/containers/systemd
cp ~/second-ear/src/deploy/second-ear.env.example ~/second-ear/second-ear.env && chmod 600 ~/second-ear/second-ear.env
$EDITOR ~/second-ear/second-ear.env            # TWILIO_ACCOUNT_SID, TWILIO_NUMBER (non-secret only)
cp ~/second-ear/src/deploy/second-ear.container ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user start second-ear
curl -s 127.0.0.1:3100/health                  # {"ok":true}
podman healthcheck run second-ear && echo healthy
# The app user can use the data dir (kill switch is readable):
podman exec second-ear touch /app/data/.probe && podman exec second-ear rm /app/data/.probe && echo data-ok
journalctl --user -u second-ear -f
```

Linger + `WantedBy=default.target` start it at boot; a failing health check restarts it.
Update: re-send the source, rebuild the image, `systemctl --user restart second-ear`.

Kill switch (no restart): `touch ~/second-ear/data/.second-ear-disabled` (remove to resume).

Receipt rate limit (`/r/<code>`, 20/min per IP) keys on `X-Real-IP`, which nginx sets to
`$remote_addr` (the real client IP via `conf.d/00-cloudflare-realip.conf`); nginx also overwrites
`X-Forwarded-For` and clears `CF-Connecting-IP`, so clients cannot spoof them. The quadlet sets
`TRUST_PROXY=1` because the port is published on 127.0.0.1 only, while with `Network=pasta` the
proxy may not look like loopback inside the container. Check after a deploy:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://second-ear.bayutrisnapati.my.id/r/ZZZZZZ   # 404
journalctl --user -u second-ear | grep 'first request'
# expect: [receipt] first request: peer=<proxy addr> trustProxy=true x-real-ip=present
# Spoofing check: 25 requests with a random X-Forwarded-For / CF-Connecting-IP must still hit 429.
for i in $(seq 25); do curl -s -o /dev/null -w '%{http_code} ' -H "X-Forwarded-For: 10.0.0.$i" \
  -H "CF-Connecting-IP: 10.0.0.$i" -H "X-Real-IP: 10.0.0.$i" https://second-ear.bayutrisnapati.my.id/r/ZZZZZZ; done; echo
```

## 4. TLS cert and nginx (sudo)

Default: self-signed cert (Cloudflare SSL mode **Full** accepts it):

```bash
sudo install -d -m 700 -o root -g root /etc/nginx/ssl/second-ear.bayutrisnapati.my.id
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=second-ear.bayutrisnapati.my.id" \
  -keyout /etc/nginx/ssl/second-ear.bayutrisnapati.my.id/privkey.pem \
  -out /etc/nginx/ssl/second-ear.bayutrisnapati.my.id/fullchain.pem
sudo restorecon -Rv /etc/nginx/ssl/second-ear.bayutrisnapati.my.id
```

Alternative: a Cloudflare Origin CA cert for `second-ear.bayutrisnapati.my.id`, saved under the same two file names.

SELinux: nginx may only proxy to `127.0.0.1:3100` when this is `on`:

```bash
getsebool httpd_can_network_connect
```

If it is `off`, turning it on (`sudo setsebool -P httpd_can_network_connect on`) changes host policy
for every nginx site: it needs sudo and explicit confirmation from the server owner first.

```bash
sudo cp ~/second-ear/src/deploy/nginx-second-ear.bayutrisnapati.my.id.conf /etc/nginx/conf.d/second-ear.bayutrisnapati.my.id.conf
sudo nginx -t && sudo systemctl reload nginx
```

## 5. Cloudflare

Zone: `bayutrisnapati.my.id` (already checked: SSL/TLS mode **Full**, WebSockets **on**, Bot Fight Mode **off**).

* DNS: `A second-ear` → origin IP, **Proxied**.
* Keep the zone SSL/TLS mode at **Full**. Do NOT switch the zone to Full (strict): other sites on
  this server use self-signed certs and would break.
* Network → WebSockets **on**.
* Do not challenge Twilio: skip Bot Fight Mode / WAF managed challenges / rate limiting for this host
  (e.g. a WAF custom rule "Skip" on `http.host eq "second-ear.bayutrisnapati.my.id"`). A challenge breaks webhooks and WSS.

## 6. Smoke test (before pointing Twilio at it)

```bash
curl -fsS https://second-ear.bayutrisnapati.my.id/health                                   # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://second-ear.bayutrisnapati.my.id/twiml/inbound   # must be 403
```

`403` proves the request went Cloudflare → nginx → app and that Twilio signature checks are on.
A Cloudflare challenge page or `502` means step 4/5 is not done yet.

## 7. Point Twilio at the server (writes to Twilio, places no calls)

No Node on the host, so run it inside the running container (it already has the secrets and
`PUBLIC_HOST=second-ear.bayutrisnapati.my.id`):

```bash
podman exec second-ear node_modules/.bin/tsx scripts/setup-twilio.ts
# copy TWIML_APP_MOCK_SID / TWIML_APP_COACH_SID into ~/second-ear/second-ear.env
systemctl --user restart second-ear
podman exec second-ear node_modules/.bin/tsx scripts/setup-twilio.ts --number
```

`--number` prints the previous Voice URL / Status Callback so you can restore them.

## 8. "Call from browser" (M6, optional)

The landing page (`/`) shows a browser call button when `TWILIO_API_KEY_SID`,
`TWILIO_API_KEY_SECRET` and `TWIML_APP_BROWSER_SID` are all set; otherwise it is hidden and
`POST /api/token` answers 503.

1. **API key** (Standard key; the secret is shown once). Either Twilio Console → Account → API keys
   & tokens → Create API key (type Standard, name `second-ear-browser`), or with the Twilio CLI:

   ```bash
   twilio api:core:keys:create --friendly-name second-ear-browser -o json
   # -> "sid": "SK…" (non-secret) and "secret": "…" (store it straight in Bitwarden, never in a file)
   ```

   Note: once both key values are set, server REST calls also authenticate with this key instead of
   the auth token (`twilioClient()`); webhook signatures are still checked with `TWILIO_AUTH_TOKEN`.

2. **Podman secret** (from your Mac; the value is never printed). Create it **before** restarting
   the unit: the quadlet references it and podman refuses to start without it.

   ```bash
   secret get '<Twilio API key secret item>' | ssh <user>@<server> 'podman secret create second-ear-twilio-api-secret -'
   ```

3. **TwiML App** `second-ear-browser` (voice URL `https://second-ear.bayutrisnapati.my.id/twiml/browser`,
   status callback `/status/call`):

   ```bash
   podman exec second-ear node_modules/.bin/tsx scripts/setup-twilio.ts --browser
   # copy TWIML_APP_BROWSER_SID into ~/second-ear/second-ear.env, plus TWILIO_API_KEY_SID=SK…
   systemctl --user daemon-reload && systemctl --user restart second-ear
   curl -s https://second-ear.bayutrisnapati.my.id/api/status   # {"open":true,"browser":true}
   ```

4. **Cloudflare Turnstile (required in production).** With `NODE_ENV=production` (set in the
   quadlet) the browser button stays **off** until both Turnstile values are set; the log says
   `[browser] browser calling is DISABLED: NODE_ENV=production requires Turnstile`. If only one value is
   set, startup warns `[turnstile] only one of TURNSTILE_SITE_KEY / TURNSTILE_SECRET is set`.
   `ALLOW_BROWSER_WITHOUT_TURNSTILE=1` in the env file is the emergency override (not recommended).

   1. Create the widget in the Cloudflare account that owns the `bayutrisnapati.my.id` zone.
      Cloudflare dashboard → **Turnstile** → **Add widget**: name `second-ear`, hostname
      `second-ear.bayutrisnapati.my.id`, widget mode **Managed**. Create it and copy the **Site Key**
      (public) and the **Secret Key** (store it straight in Bitwarden).
   2. Two values are needed:
      - `TURNSTILE_SITE_KEY=0x4…` → env file `~/second-ear/second-ear.env` (not secret; shown in the page).
      - `TURNSTILE_SECRET` → podman secret `second-ear-turnstile`:

        ```bash
        secret get '<Turnstile secret item>' | ssh <user>@<server> 'podman secret create second-ear-turnstile -'
        ```

   3. Uncomment `Secret=second-ear-turnstile,type=env,target=TURNSTILE_SECRET` in
      `second-ear.container` (only after the secret exists, otherwise the unit will not start), then
      `systemctl --user daemon-reload && systemctl --user restart second-ear`.
   4. Check: `curl -s https://second-ear.bayutrisnapati.my.id/api/status` → `"browser":true`, and the page shows
      the Turnstile widget above the button.

### Cost guards

- **Daily budget** `DAILY_BUDGET_USD` (default 2), of which the browser button may use
  `BROWSER_BUDGET_USD` (default 1.2); when the browser share is used up the phone line stays open.
  Counter: `~/second-ear/data/budget.json`. The estimate uses the real session duration (started
  minutes × rate); sessions still running at `SIGTERM` (`podman stop`, restart) are charged up to then.
- **Call limiter** (total, per number, browser bucket, browser tokens per IP): `~/second-ear/data/limits.json`,
  survives restarts. IP keys are stored hashed. `BROWSER_TOKENS_PER_IP_PER_DAY` (default 4) counts
  IPv6 clients per /64.
- **Corrupt counter files fail closed**: an unreadable or malformed `budget.json`/`limits.json` refuses
  new calls until 00:00 UTC (`[budget]`/`[limits] … failing closed`). Fix or delete the file to reopen.
- **Intake backstop**: a call that has not reached the conference `INTAKE_MAX_SECONDS` (default 90)
  after it started is completed via REST (ConversationRelay has no `timeLimit`; the conference
  leg has Twilio's own `<Dial timeLimit>`).
- **Balance watch** every 10 minutes with the Auth Token (an API key cannot read the balance):
  below `MIN_BALANCE_USD` (default 3) an automatic kill switch turns on. After 3 failed checks in a
  row it logs an error; with `BALANCE_FAIL_CLOSED=1` it also refuses new calls until a check succeeds.

Look for `[balance]`, `[budget]`, `[limits]`, `[token]` and `[shutdown]` lines in `journalctl`.
