import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import type { RejectReason } from "../guard/limits.js";
import { clientIp, escapeHtml, IpRateLimiter, trustProxyFromEnv } from "../receipt/page.js";
import type { Language } from "../session/types.js";
import {
  BROWSER_TOKEN_TTL_SEC,
  mintVoiceToken,
  parseBrowserLanguage,
  type BrowserConfig,
  type BrowserIdentities,
  type TurnstileVerifier,
} from "./browser.js";
import { ICONS, THEME_CSS } from "./theme.js";

export interface LandingView {
  /** E.164 Twilio number, e.g. +16672131860. */
  phoneNumber?: string;
  repoUrl?: string;
  /** Browser calling configured (API key + TwiML App present). */
  browserConfigured: boolean;
  turnstileSiteKey?: string;
}

/** +1XXXXXXXXXX -> "+1 (667) 213-1860"; other numbers are shown as given. */
export function formatPhone(e164: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return us ? `+1 (${us[1]}) ${us[2]}-${us[3]}` : e164;
}

const STYLE = `${THEME_CSS}
.wrap{max-width:68rem;margin:0 auto;padding:0 1rem}
.nav{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;padding:1rem 0}
.nav .eyebrow{font-size:.7rem}
.hero{display:grid;gap:2rem;padding:1.5rem 0 2.5rem;align-items:center}
h1{font-size:clamp(2rem,7vw,3.4rem);line-height:1.05;letter-spacing:-.035em;margin:.75rem 0 1rem;text-wrap:balance}
h1 em{font-style:normal;color:var(--accent)}
.lead{font-size:clamp(1.05rem,2.4vw,1.2rem);color:var(--muted);max-width:36rem;margin:0}
.cta{display:flex;flex-wrap:wrap;gap:.75rem;margin:1.5rem 0 0}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:.5rem;min-height:2.9rem;padding:.65rem 1.3rem;border-radius:999px;border:1px solid transparent;font:inherit;font-weight:650;text-decoration:none;cursor:pointer;background:var(--accent);color:var(--accent-ink);transition:transform .15s ease,background-color .15s ease}
.btn:hover{text-decoration:none}.btn:active{transform:translateY(1px)}
.btn.ghost{background:transparent;color:var(--ink);border-color:var(--line)}
.btn.hangup{background:var(--danger);color:var(--surface)}
.btn:disabled{background:var(--sunken);color:var(--muted);border-color:var(--line);cursor:not-allowed;transform:none}
.facts{display:flex;flex-wrap:wrap;gap:.5rem;margin:1.5rem 0 0;padding:0;list-style:none}
.demo{margin:0;padding:1rem;display:grid;gap:.6rem}
.demo .bar{display:flex;align-items:center;justify-content:space-between;gap:.5rem;font-size:.8rem;color:var(--muted);padding:0 .15rem .4rem;border-bottom:1px solid var(--line)}
.bubble{margin:0;padding:.7rem .85rem;border-radius:14px;background:var(--sunken);max-width:92%}
.bubble b{display:block;font-size:.72rem;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.bubble.you{justify-self:end;background:var(--accent-soft)}.bubble.you b{color:var(--accent)}
.bubble.coach{background:var(--whisper-soft);box-shadow:inset 3px 0 0 var(--whisper-line);font-style:italic}
.bubble.coach b{color:var(--whisper);font-style:normal}
.note{font-size:.8rem;margin:.1rem .15rem 0}
section{padding:2.25rem 0}
h2{font-size:clamp(1.4rem,3.6vw,1.9rem);letter-spacing:-.02em;line-height:1.2;margin:.4rem 0 1.25rem}
h3{font-size:1.05rem;margin:0 0 .35rem;line-height:1.35}
.alert{display:flex;gap:.6rem;align-items:flex-start;margin:0 0 1rem;padding:.8rem 1rem;border-radius:12px;background:var(--warn-soft);color:var(--warn);font-weight:600}
.hidden{display:none!important}
.grid{display:grid;gap:1rem}
.try .card{display:flex;flex-direction:column;gap:.85rem}
.card-h{display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap}
.card-h h3{display:flex;align-items:center;gap:.5rem;margin:0}.card-h h3 .icon{color:var(--accent)}
.phone{font:700 clamp(1.5rem,5vw,1.9rem)/1.2 var(--mono);letter-spacing:-.02em;color:var(--ink);text-decoration:none}
.phone:hover{color:var(--accent)}
.card p{margin:0}
.field{display:grid;gap:.3rem;font-size:.9rem;font-weight:600}
select{font:inherit;font-weight:500;min-height:2.75rem;padding:.4rem .75rem;border-radius:10px;border:1px solid var(--line);background:var(--surface);color:var(--ink)}
.panel{display:grid;gap:.75rem;padding:1rem;border-radius:12px;background:var(--sunken)}
.row{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap}
.row.between{justify-content:space-between}
.status{display:flex;align-items:center;gap:.55rem;font-weight:650;margin:0}
.dot{width:.65rem;height:.65rem;border-radius:50%;flex:none;background:var(--muted)}
[data-phase=ready] .dot{background:var(--ok)}
[data-phase=connecting] .dot{background:var(--whisper-line);animation:pulse 1.2s ease-in-out infinite}
[data-phase=connected] .dot{background:var(--danger);animation:pulse 1.6s ease-in-out infinite}
[data-phase=error] .dot,[data-phase=unavailable] .dot{background:var(--warn)}
@keyframes pulse{50%{opacity:.35}}
.timer{font:600 1.05rem/1 var(--mono);font-variant-numeric:tabular-nums}
.stages{display:grid;grid-template-columns:repeat(4,1fr);gap:.35rem;margin:0;padding:0;list-style:none}
.stages li{font-size:.72rem;font-weight:600;color:var(--muted);padding-top:.45rem;border-top:3px solid var(--line)}
.stages li.done{border-color:var(--accent);color:var(--ink)}
.stages li[aria-current=step]{border-color:var(--accent);color:var(--accent)}
.mic{flex:1;min-width:5rem;max-width:10rem;height:.45rem;border-radius:999px;background:var(--line);overflow:hidden}
.mic span{display:block;height:100%;width:0;background:var(--ok);transition:width .1s linear}
.error{margin:0;padding:.7rem .9rem;border-radius:10px;background:var(--danger-soft);color:var(--danger);font-weight:600}
.small{font-size:.85rem}
.steps{list-style:none;margin:0;padding:0}
.steps .num{display:inline-grid;place-items:center;width:2.25rem;height:2.25rem;border-radius:10px;background:var(--accent-soft);color:var(--accent);margin-bottom:.9rem}
.steps .num .icon{width:1.15rem;height:1.15rem}
.steps .k{display:block;font:600 .72rem/1 var(--mono);color:var(--muted);margin-bottom:.4rem}
.steps p{margin:0;color:var(--muted)}
.steps .quote{margin:.75rem 0 0;padding:.6rem .8rem;border-radius:10px;background:var(--whisper-soft);color:var(--whisper);font-size:.9rem;font-style:italic}
.chips{display:flex;flex-wrap:wrap;gap:.45rem;margin:1rem 0 0;padding:0;list-style:none}
.privacy{list-style:none;margin:0;padding:0}
.privacy li{display:flex;gap:.65rem}.privacy .icon{color:var(--accent);margin-top:.2rem}
footer{border-top:1px solid var(--line);margin-top:1.5rem;padding:1.5rem 0 2.5rem;font-size:.85rem;color:var(--muted);display:flex;flex-wrap:wrap;gap:.5rem 1.25rem;justify-content:space-between}
@media(min-width:44rem){.grid.two{grid-template-columns:1fr 1fr}.grid.three{grid-template-columns:repeat(3,1fr)}.privacy.grid{grid-template-columns:1fr 1fr}}
@media(min-width:60rem){.hero{grid-template-columns:1.15fr .85fr;padding:3rem 0 3.5rem}.card{padding:1.5rem}}`;

/** Server-rendered landing page (English). All dynamic values are HTML-escaped; no inline script. */
export function renderLanding(view: LandingView): string {
  const e = escapeHtml;
  const phone = view.phoneNumber
    ? `<p><a class="phone" href="tel:${e(view.phoneNumber)}">${e(formatPhone(view.phoneNumber))}</a></p><p class="muted small">US number. Calls from outside the US may cost you international rates.</p>`
    : `<p class="muted">The phone line is not configured on this server.</p>`;
  const phoneBadge = view.phoneNumber ? `<span class="pill">24/7 line</span>` : `<span class="pill neutral">Not configured</span>`;
  const turnstile = view.turnstileSiteKey
    ? `<div class="cf-turnstile" data-sitekey="${e(view.turnstileSiteKey)}" data-size="flexible"></div>`
    : "";
  const browser = view.browserConfigured
    ? `<label class="field" for="lang">Language of the call<select id="lang"><option value="en-US">English</option><option value="id-ID">Bahasa Indonesia</option></select></label>
${turnstile}
<div class="panel" id="call-panel" data-phase="checking">
<div class="row between"><p class="status"><span class="dot" aria-hidden="true"></span><span id="status" role="status" aria-live="polite">Checking capacity…</span></p><span class="timer"><span class="visually-hidden">Call time </span><span id="timer">0:00</span></span></div>
<ol class="stages" aria-label="Call progress"><li data-stage="ready">Ready</li><li data-stage="connecting">Connecting</li><li data-stage="connected">On the call</li><li data-stage="ended">Ended</li></ol>
<div class="row" aria-hidden="true"><span class="small muted">Mic level</span><span class="mic"><span id="mic-level"></span></span></div>
</div>
<p class="error hidden" id="error" role="alert"></p>
<div><button class="btn" id="call-btn" type="button" disabled>Call from browser</button></div>
<p class="muted small">Uses your microphone (WebRTC). Works in current Chrome, Edge, Firefox and Safari. Headphones recommended so you hear the whisper clearly.</p>`
    : `<p class="muted">Browser calling is not enabled on this server. Please use the phone number.</p>`;
  const browserBadge = view.browserConfigured
    ? `<span class="pill neutral" id="avail">Checking…</span>`
    : `<span class="pill neutral">Off</span>`;
  const repo = view.repoUrl ? `<a href="${e(view.repoUrl)}" rel="noopener">Source on GitHub</a>` : "";
  const navRepo = view.repoUrl ? `<a class="btn ghost" href="${e(view.repoUrl)}" rel="noopener">GitHub</a>` : "";
  const tactics = ["Retention discount", "Membership freeze", "Cancellation fee", "“Come to the branch”", "“Why are you leaving?”", "Stalling", "Guilt trip"];
  const turnstileScript = view.turnstileSiteKey ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : "";
  const sdkScripts = view.browserConfigured ? `<script src="/static/twilio-voice.min.js" defer></script><script src="/static/app.js" defer></script>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Second Ear: a live coach that whispers only to you during tough phone calls</title>
<meta name="description" content="Practice a hard customer-service call while an AI coach whispers tactics only you can hear.">
<meta name="color-scheme" content="light dark"><style>${STYLE}</style>${turnstileScript}${sdkScripts}</head>
<body><div class="wrap">
<header class="nav"><span class="brand">${ICONS.ear}Second Ear</span><span class="row"><span class="eyebrow">Twilio Voice AI Hackathon · Track 1</span>${navRepo}</span></header>
<main>
<div class="hero">
<div>
<span class="pill">${ICONS.whisper}Live AI call coach</span>
<h1>A coach in your ear for <em>tough phone calls.</em></h1>
<p class="lead">A live coach that whispers tactics only to you while you talk to a stubborn customer-service agent, then hands you a receipt of what was promised.</p>
<div class="cta"><a class="btn" href="#try">${ICONS.phone}Try the demo call</a><a class="btn ghost" href="#how">How it works</a></div>
<ul class="facts" aria-label="Key facts"><li class="pill neutral">Only you hear the coach</li><li class="pill neutral">Whispers of a few words</li><li class="pill neutral">English &amp; Bahasa Indonesia</li></ul>
</div>
<figure class="card demo" aria-label="Example of a coached call">
<div class="bar"><span>FlexFit · Retention</span><span class="pill neutral">Example</span></div>
<p class="bubble"><b>Agent</b>Before I cancel, how about 50% off for the next three months?</p>
<p class="bubble coach"><b>Coach · whisper, only you</b>Retention discount. Decline, ask to cancel today.</p>
<p class="bubble you"><b>You</b>No thanks. Please cancel it today.</p>
<p class="bubble"><b>Agent</b>Done. Your confirmation number is FF-4821.</p>
<figcaption class="muted note">Illustration of a practice call. Dana from FlexFit is a demo bot.</figcaption>
</figure>
</div>

<section id="try" aria-labelledby="try-h">
<p class="eyebrow">Try it now</p>
<h2 id="try-h">Make a practice call</h2>
<p class="alert hidden" id="capacity" role="status">${ICONS.alert}<span>Demo capacity reached for today. Please come back tomorrow.</span></p>
<div class="grid two try">
<div class="card"><div class="card-h"><h3>${ICONS.phone}Call the demo line</h3>${phoneBadge}</div>${phone}</div>
<div class="card" id="browser-card"><div class="card-h"><h3>${ICONS.globe}Call from browser</h3>${browserBadge}</div><p class="muted small">No phone needed, great for judges outside the US.</p>${browser}</div>
</div>
</section>

<section id="how" aria-labelledby="how-h">
<p class="eyebrow">How it works</p>
<h2 id="how-h">Three steps, one call</h2>
<ol class="steps grid three">
<li class="card"><span class="num">${ICONS.phone}</span><span class="k">STEP 1</span><h3>Tell the intake what you want.</h3><p>Call the number or click “Call from browser”. A short AI intake asks your goal, e.g. "cancel my gym membership".</p></li>
<li class="card"><span class="num">${ICONS.ear}</span><span class="k">STEP 2</span><h3>Talk to the agent, get whispers.</h3><p>You are joined to a call with the agent. A coach listens and whispers short tips that only you hear (Twilio Conference coaching).</p><p class="quote">“Retention discount. Decline, ask to cancel today.”</p></li>
<li class="card"><span class="num">${ICONS.receipt}</span><span class="k">STEP 3</span><h3>Get your receipt.</h3><p>At the end the coach recaps what was agreed and spells a 6-character code. Open <code>/r/&lt;code&gt;</code> to see the commitments, tactics and transcript.</p></li>
</ol>
</section>

<section aria-labelledby="demo-h">
<p class="eyebrow">The demo scenario</p>
<h2 id="demo-h">Cancel a gym membership. Don’t get talked out of it.</h2>
<div class="card"><p>You want to cancel your gym membership. <strong>Dana from FlexFit Retention</strong> (a bot, not a real company) will offer discounts, a freeze, a cancellation fee and "you have to come to the branch". Hold your ground; the coach helps you get a confirmation number, the last billing date and written confirmation.</p>
<ul class="chips" aria-label="Retention tactics the coach names">${tactics.map((x) => `<li class="pill danger">${x}</li>`).join("")}</ul></div>
</section>

<section aria-labelledby="priv-h">
<p class="eyebrow">Privacy &amp; limits</p>
<h2 id="priv-h">Built to be safe to try</h2>
<ul class="privacy grid">
<li class="card">${ICONS.shield}<p>Second Ear does not record or store call audio. To run the call, the phone provider (Twilio) and AI services process your audio and its text live. What is kept is a receipt with the transcript and summary; transcripts go to server logs only when debug logging is on.</p></li>
<li class="card">${ICONS.clock}<p>Transcripts and receipts are deleted after 7 days. Phone numbers are masked in logs.</p></li>
<li class="card">${ICONS.whisper}<p>The counterpart is Dana, an AI demo bot, and the coach is an AI that only you can hear. Calling a real business is not released yet.</p></li>
<li class="card">${ICONS.alert}<p>Calls are limited to 6 minutes, and there is a small daily demo budget.</p></li>
</ul>
</section>
</main>
<footer><span>Second Ear · demo, not legal or financial advice</span>${repo}</footer>
</div></body></html>`;
}

/**
 * CSP: own scripts only (+ Turnstile when enabled). Voice SDK 2.19 hosts (checked in its source):
 * signalling wss://voice-js.<edge>.twilio.com, insights https://eventgw[.<region>].twilio.com,
 * both covered by the *.twilio.com wildcards (a CSP `*.` matches nested subdomains too); ringtone
 * sounds from sdk.twilio.com / media.twiliocdn.com (sounds are disabled in app.js anyway).
 */
export function landingCsp(turnstile: boolean): string {
  const cf = turnstile ? " https://challenges.cloudflare.com" : "";
  return [
    "default-src 'none'",
    `script-src 'self'${cf}`,
    "style-src 'unsafe-inline'",
    `connect-src 'self' https://*.twilio.com wss://*.twilio.com${cf}`,
    "media-src 'self' https://sdk.twilio.com https://media.twiliocdn.com blob:",
    ...(turnstile ? [`frame-src${cf}`] : []),
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const COMMON_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  // Microphone for the browser call, from this origin only.
  "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
};

const here = path.dirname(fileURLToPath(import.meta.url));

/** Twilio Voice JS SDK browser bundle, served from node_modules (no CDN, no bundler). */
export function voiceSdkPath(): string {
  const entry = createRequire(import.meta.url).resolve("@twilio/voice-sdk");
  // .../@twilio/voice-sdk/es5/twilio.js -> .../@twilio/voice-sdk/dist/twilio.min.js
  return path.join(path.dirname(entry), "..", "dist", "twilio.min.js");
}

export const APP_JS_PATH = path.join(here, "public", "app.js");

export interface TokenGate {
  /** Non-counting admission check for a browser call; the reason when it would be refused. */
  check(): RejectReason | undefined;
  /** Status for the landing page. */
  status(): { open: boolean; browser: boolean };
}

export interface WebRouterDeps {
  view: () => LandingView;
  browser: () => BrowserConfig | undefined;
  identities: BrowserIdentities;
  gate: TokenGate;
  /** Set = Turnstile enabled: POST /api/token needs a valid `turnstile` response. */
  verifyTurnstile?: TurnstileVerifier | undefined;
  /** Daily browser-token quota per IP (IPv6: per /64), persisted by the call limiter. */
  ipQuota?: { allow(ip: string): boolean; count(ip: string): void };
  tokenLimiter?: IpRateLimiter;
  trustProxy?: boolean;
}

export const TOKEN_RATE_LIMIT = 5;
export const TOKEN_RATE_WINDOW_MS = 10 * 60 * 1000;

/** Polite message per refusal (shown in the browser UI). */
export const TOKEN_REJECT_MESSAGES: Record<RejectReason, string> = {
  disabled: "Second Ear is paused right now. Please try again later.",
  busy: "All practice lines are busy right now. Please try again in a few minutes.",
  "global-limit": "Demo capacity reached for today. Please come back tomorrow.",
  budget: "Demo capacity reached for today. Please come back tomorrow.",
  "daily-limit": "Today's demo calls are used up. Please come back tomorrow.",
  "anonymous-limit": "Today's demo calls are used up. Please come back tomorrow.",
  "browser-limit": "Today's browser demo calls are used up. Please try again tomorrow, or call the phone number.",
};

function readOnce(file: string): () => Buffer | undefined {
  let cached: Buffer | undefined;
  return () => {
    if (cached) return cached;
    try {
      cached = readFileSync(file);
    } catch (err) {
      console.error(`[web] cannot read ${file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    return cached;
  };
}

/** GET /, GET /static/*, GET /api/status, POST /api/token. */
export function webRouter(deps: WebRouterDeps): Router {
  const router = Router();
  const trustProxy = deps.trustProxy ?? trustProxyFromEnv();
  const tokenLimiter = deps.tokenLimiter ?? new IpRateLimiter(TOKEN_RATE_LIMIT, TOKEN_RATE_WINDOW_MS);
  const sdk = readOnce(voiceSdkPath());
  const appJs = readOnce(APP_JS_PATH);

  router.get("/", (_req: Request, res: Response) => {
    const view = deps.view();
    res.set({ ...COMMON_HEADERS, "Content-Security-Policy": landingCsp(Boolean(view.turnstileSiteKey)), "Cache-Control": "no-cache" });
    res.status(200).type("html").send(renderLanding(view));
  });

  const sendStatic = (res: Response, body: Buffer | undefined, maxAge: number): void => {
    if (!body) {
      res.set({ ...COMMON_HEADERS, "Cache-Control": "no-store" });
      res.status(404).type("text").send("Not found");
      return;
    }
    res.set({ ...COMMON_HEADERS, "Cache-Control": `public, max-age=${maxAge}` });
    res.status(200).type("application/javascript").send(body);
  };
  router.get("/static/twilio-voice.min.js", (_req, res) => sendStatic(res, sdk(), 86_400));
  router.get("/static/app.js", (_req, res) => sendStatic(res, appJs(), 300));
  router.use("/static", (_req, res) => {
    res.set({ ...COMMON_HEADERS, "Cache-Control": "no-store" });
    res.status(404).type("text").send("Not found");
  });

  // Every /api response (including 404s and errors) is private and never cached.
  router.use("/api", (_req, res, next) => {
    res.set({ ...COMMON_HEADERS, "Cache-Control": "no-store" });
    next();
  });

  router.get("/api/status", (_req, res) => {
    res.json(deps.gate.status());
  });

  router.post("/api/token", express.json({ limit: "4kb" }), (req: Request, res: Response) => {
    const cfg = deps.browser();
    if (!cfg) {
      res.status(503).json({ error: "disabled", message: "Browser calling is not enabled on this server." });
      return;
    }
    const ip = clientIp(req, trustProxy);
    if (!tokenLimiter.allow(ip)) {
      res.status(429).set("Retry-After", "600").json({ error: "rate-limited", message: "Too many attempts. Please wait a few minutes." });
      return;
    }
    if (deps.ipQuota && !deps.ipQuota.allow(ip)) {
      console.warn("[token] refused (ip-daily-limit)");
      res.status(429).json({
        error: "ip-daily-limit",
        message: "Today's browser demo calls from your network are used up. Please try again tomorrow, or call the phone number.",
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const language: Language | undefined = parseBrowserLanguage(body.lang);
    if (!language) {
      res.status(400).json({ error: "bad-lang", message: "Language must be en-US or id-ID." });
      return;
    }
    const issue = (): void => {
      const reason = deps.gate.check();
      if (reason) {
        const status = reason === "disabled" ? 503 : 429;
        console.warn(`[token] refused (${reason})`);
        res.status(status).json({ error: reason, message: TOKEN_REJECT_MESSAGES[reason] });
        return;
      }
      const identity = deps.identities.issue(language);
      let token: string;
      try {
        token = mintVoiceToken(cfg, identity);
      } catch (err) {
        console.error(`[token] minting failed: ${(err as Error).message}`);
        res.status(500).json({ error: "token-failed", message: "Could not start a browser call. Please try again." });
        return;
      }
      deps.ipQuota?.count(ip);
      console.log(`[token] issued browser identity (lang=${language}, ttl=${BROWSER_TOKEN_TTL_SEC}s)`);
      res.status(200).json({ token, ttl: BROWSER_TOKEN_TTL_SEC });
    };
    if (!deps.verifyTurnstile) {
      issue();
      return;
    }
    const captcha = typeof body.turnstile === "string" ? body.turnstile.slice(0, 2048) : "";
    if (!captcha) {
      res.status(403).json({ error: "captcha", message: "Please complete the human check first." });
      return;
    }
    deps
      .verifyTurnstile(captcha, ip)
      .then((ok) => {
        if (!ok) {
          res.status(403).json({ error: "captcha", message: "The human check failed. Please try again." });
          return;
        }
        issue();
      })
      .catch((err: unknown) => {
        console.error(`[token] turnstile check failed: ${(err as Error).message}`);
        res.status(503).json({ error: "captcha", message: "The human check is unavailable. Please try again later." });
      });
  });

  // Body parser errors on /api (malformed or oversized JSON) answer JSON, not Express' HTML page.
  router.use("/api", (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const type = (err as { type?: unknown } | null)?.type;
    if (type === "entity.parse.failed") {
      res.status(400).json({ error: "bad-json", message: "The request was not valid JSON. Please reload the page and try again." });
      return;
    }
    if (type === "entity.too.large") {
      res.status(413).json({ error: "too-large", message: "The request was too large." });
      return;
    }
    next(err);
  });

  return router;
}
