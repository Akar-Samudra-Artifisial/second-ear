import { Router, type Request, type Response } from "express";
import type { Language, Speaker } from "../session/types.js";
import { ICONS, THEME_CSS } from "../web/theme.js";
import type { Receipt } from "./builder.js";
import type { ReceiptStore } from "./store.js";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface PageText {
  htmlLang: string;
  heading: string;
  outcome: Record<Receipt["outcome"], string>;
  commitments: string;
  noCommitments: string;
  said: string;
  deadline: string;
  tactics: string;
  noTactics: string;
  timeline: string;
  speakers: Record<Speaker, string>;
  duration: string;
  summaryByAi: string;
  disclaimer: string;
  counterpart: string;
  created: string;
  playbook: string;
  receiptCode: string;
  format: string;
  acceptedOffer: string;
  source: Record<Receipt["commitments"][number]["source"], string>;
  kind: string;
  summary: string;
  noTranscript: string;
  dateLocale: string;
}

const TEXT: Record<Language, PageText> = {
  "en-US": {
    htmlLang: "en",
    heading: "Call receipt",
    outcome: { cancelled: "Cancelled", "accepted-offer": "Offer accepted", unresolved: "Not resolved" },
    commitments: "What was agreed",
    noCommitments: "The agent did not state any number, date or commitment.",
    said: "said at",
    deadline: "Deadline",
    tactics: "Tactics detected",
    noTactics: "No retention tactic detected.",
    timeline: "Transcript",
    speakers: { opponent: "Agent", user: "You", coach: "Coach (whisper)" },
    duration: "Call length",
    summaryByAi: "Summary written by AI from the transcript.",
    disclaimer:
      "Demo: this was a practice call with a bot (Dana from FlexFit is not a real company). Nothing here is a real cancellation or contract. Transcripts are machine-generated and may contain errors. This receipt is deleted after 7 days.",
    counterpart: "Counterpart",
    created: "Created",
    playbook: "Playbook",
    receiptCode: "Receipt code",
    format: "Format",
    acceptedOffer: "Offer accepted",
    source: { ledger: "Logged live by the coach", llm: "Extracted by AI, quote verified" },
    kind: "Type",
    summary: "Summary",
    noTranscript: "No transcript was captured.",
    dateLocale: "en-US",
  },
  "id-ID": {
    htmlLang: "id",
    heading: "Tanda terima panggilan",
    outcome: { cancelled: "Dibatalkan", "accepted-offer": "Tawaran diterima", unresolved: "Belum selesai" },
    commitments: "Yang disepakati",
    noCommitments: "Petugas tidak menyebut nomor, tanggal, atau komitmen apa pun.",
    said: "disebut pada",
    deadline: "Tenggat",
    tactics: "Taktik yang terdeteksi",
    noTactics: "Tidak ada taktik retensi yang terdeteksi.",
    timeline: "Transkrip",
    speakers: { opponent: "Petugas", user: "Anda", coach: "Pelatih (bisikan)" },
    duration: "Durasi panggilan",
    summaryByAi: "Ringkasan ditulis AI dari transkrip.",
    disclaimer:
      "Demo: ini panggilan latihan dengan bot (Dana dari FlexFit bukan perusahaan sungguhan). Tidak ada pembatalan atau kontrak sungguhan di sini. Transkrip dibuat mesin dan bisa keliru. Tanda terima ini dihapus setelah 7 hari.",
    counterpart: "Lawan bicara",
    created: "Dibuat",
    playbook: "Playbook",
    receiptCode: "Kode tanda terima",
    format: "Format",
    acceptedOffer: "Tawaran yang diterima",
    source: { ledger: "Dicatat langsung oleh pelatih", llm: "Diekstrak AI, kutipan terverifikasi" },
    kind: "Jenis",
    summary: "Ringkasan",
    noTranscript: "Tidak ada transkrip yang terekam.",
    dateLocale: "id-ID",
  },
};

const clock = (sec: number): string => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

const STYLE = `${THEME_CSS}
main{max-width:46rem;margin:0 auto;padding:1.25rem 1rem 3rem}
.top{display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap;margin-bottom:1.75rem}
.top .code{font:600 .85rem/1 var(--mono);letter-spacing:.12em;padding:.45rem .7rem;border:1px dashed var(--line);border-radius:8px;color:var(--muted)}
h1{font-size:clamp(1.55rem,5vw,2.15rem);line-height:1.15;letter-spacing:-.02em;margin:.35rem 0 1.25rem;text-wrap:balance}
h2{display:flex;align-items:center;gap:.5rem;font-size:1.05rem;margin:2.25rem 0 .8rem}
h2 .icon{color:var(--accent)}
h2 .count{font:600 .75rem/1 var(--mono);padding:.25rem .45rem;border-radius:999px;background:var(--sunken);color:var(--muted)}
.summary .lead{font-size:1.05rem;margin:.85rem 0 0}
.summary .src{font-size:.85rem;margin:.5rem 0 0}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(9.5rem,1fr));gap:.9rem 1.25rem;margin:1.25rem 0 0;padding-top:1.1rem;border-top:1px solid var(--line)}
.meta dt{font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;font-weight:650;color:var(--muted)}
.meta dd{margin:.1rem 0 0;font-weight:600;overflow-wrap:anywhere}
.list{list-style:none;padding:0;margin:0;display:grid;gap:.75rem}
.commit .what{margin:0;font-weight:600}
.commit .value{margin:.2rem 0 0;font:650 1.4rem/1.3 var(--mono);overflow-wrap:anywhere}
.commit .deadline{margin:.25rem 0 0;font-size:.9rem}
.commit blockquote{display:flex;gap:.5rem;margin:.85rem 0 0;padding:.7rem .85rem;border-radius:10px;background:var(--sunken);font-size:.92rem}
.commit blockquote .icon{width:1rem;height:1rem;margin-top:.25rem;color:var(--muted)}
.chips{display:flex;flex-wrap:wrap;gap:.4rem;margin:.75rem 0 0;padding:0;list-style:none}
.chip{font-size:.76rem;line-height:1.5;padding:.1rem .55rem;border-radius:6px;border:1px solid var(--line);color:var(--muted)}
.chip.mono{font-size:.72rem}
.tactics{list-style:none;margin:0;padding:0}
.tactics li{display:flex;align-items:center;gap:.75rem;padding:.6rem 0;border-bottom:1px solid var(--line)}
.tactics li:last-child{border:0;padding-bottom:0}.tactics li:first-child{padding-top:0}
.t{font:500 .8rem/1.4 var(--mono);color:var(--muted);min-width:2.75rem}
.tl{list-style:none;margin:0;padding:0;display:grid;gap:.25rem}
.tl li{display:grid;grid-template-columns:2.75rem 1fr;gap:.25rem .75rem;padding:.6rem .7rem;border-radius:10px}
.tl .t{padding-top:.15rem}
.tl .who{font-size:.8rem;font-weight:700;letter-spacing:.02em;color:var(--muted)}
.tl .user .who{color:var(--accent)}
.tl .coach{background:var(--whisper-soft);box-shadow:inset 3px 0 0 var(--whisper-line)}
.tl .coach .who{color:var(--whisper)}
.tl p{margin:.1rem 0 0;overflow-wrap:anywhere}
.tag{display:inline-block;margin-left:.4rem;padding:0 .45rem;border-radius:6px;background:var(--danger-soft);color:var(--danger);font-size:.74rem;font-weight:600;vertical-align:.05em}
footer{display:flex;gap:.6rem;margin:2.5rem 0 0;padding-top:1.25rem;border-top:1px solid var(--line);font-size:.85rem;color:var(--muted)}
footer .icon{width:1.1rem;height:1.1rem;margin-top:.15rem}footer p{margin:0}
@media(min-width:40rem){main{padding-top:2rem}.card{padding:1.5rem}}`;

const OUTCOME_LOOK: Record<Receipt["outcome"], { cls: string; icon: string }> = {
  cancelled: { cls: "ok", icon: ICONS.check },
  "accepted-offer": { cls: "", icon: ICONS.tag },
  unresolved: { cls: "warn", icon: ICONS.alert },
};

/** createdAt (epoch ms) in the receipt language, always UTC so the server's zone does not leak in. */
function formatCreated(ms: number, locale: string): string {
  if (!Number.isFinite(ms)) return "—";
  try {
    return `${new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(ms))} UTC`;
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Server-rendered receipt page. Every value from the call is HTML-escaped. No script, no external assets. */
export function renderReceipt(receipt: Receipt): string {
  const t = TEXT[receipt.language] ?? TEXT["en-US"];
  const e = escapeHtml;
  const tacticLabel = new Map(receipt.tactics.map((x) => [x.code, x.label]));
  const look = OUTCOME_LOOK[receipt.outcome] ?? { cls: "neutral", icon: ICONS.alert };
  const commitments = receipt.commitments.length
    ? `<ul class="list">${receipt.commitments
        .map(
          (c) =>
            `<li class="card commit"><p class="what">${e(c.what)}</p><p class="value">${e(c.value)}</p>${c.deadline ? `<p class="deadline muted">${e(t.deadline)}: ${e(c.deadline)}</p>` : ""}<blockquote>${ICONS.quote}<span>${e(c.quote)} <span class="muted">(${e(t.said)} ${clock(c.atSec)})</span></span></blockquote><ul class="chips"><li class="chip">${e(t.source[c.source] ?? c.source)}</li><li class="chip mono" title="${e(t.kind)}"><span class="visually-hidden">${e(t.kind)}: </span>${e(c.kind)}</li></ul></li>`,
        )
        .join("")}</ul>`
    : `<p class="card muted">${e(t.noCommitments)}</p>`;
  const tactics = receipt.tactics.length
    ? `<div class="card"><ol class="tactics">${receipt.tactics.map((x) => `<li><span class="t">${clock(x.atSec)}</span><span class="pill danger">${e(x.label)}</span></li>`).join("")}</ol></div>`
    : `<p class="card muted">${e(t.noTactics)}</p>`;
  const timeline = receipt.timeline.length
    ? `<div class="card"><ol class="tl">${receipt.timeline
        .map((l) => {
          const tag = l.tactic ? `<span class="tag">${e(tacticLabel.get(l.tactic) ?? l.tactic)}</span>` : "";
          const cls = l.speaker === "coach" ? "coach" : l.speaker === "user" ? "user" : "opponent";
          return `<li class="${cls}"><span class="t">${clock(l.atSec)}</span><div><span class="who">${e(t.speakers[l.speaker] ?? l.speaker)}</span>${tag}<p>${e(l.text)}</p></div></li>`;
        })
        .join("")}</ol></div>`
    : `<p class="card muted">${e(t.noTranscript)}</p>`;
  const offer = receipt.acceptedOffer
    ? `<div><dt>${e(t.acceptedOffer)}</dt><dd>${e(tacticLabel.get(receipt.acceptedOffer) ?? receipt.acceptedOffer)}</dd></div>`
    : "";
  const count = (n: number): string => `<span class="count">${n}</span>`;
  return `<!doctype html>
<html lang="${t.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="color-scheme" content="light dark"><title>${e(t.heading)} ${e(receipt.code)}</title><style>${STYLE}</style></head>
<body><main>
<header class="top"><span class="brand">${ICONS.ear}Second Ear</span><span class="code"><span class="visually-hidden">${e(t.receiptCode)}: </span>${e(receipt.code)}</span></header>
<p class="eyebrow">${e(t.heading)}</p>
<h1>${e(receipt.title)}</h1>
<section class="card summary" aria-labelledby="sum-h"><h2 id="sum-h" class="visually-hidden">${e(t.summary)}</h2>
<span class="pill ${look.cls}">${look.icon}${e(t.outcome[receipt.outcome])}</span>
<p class="lead">${e(receipt.summary)}</p>${receipt.summarySource === "llm" ? `<p class="src muted">${e(t.summaryByAi)}</p>` : ""}
<dl class="meta">
<div><dt>${e(t.counterpart)}</dt><dd>${e(receipt.counterpart.name)} · ${e(receipt.counterpart.company)}</dd></div>
<div><dt>${e(t.duration)}</dt><dd class="mono">${clock(receipt.durationSec)}</dd></div>
<div><dt>${e(t.created)}</dt><dd>${e(formatCreated(receipt.createdAt, t.dateLocale))}</dd></div>
${offer}<div><dt>${e(t.playbook)}</dt><dd class="mono">${e(receipt.playbookId)}</dd></div>
<div><dt>${e(t.receiptCode)}</dt><dd class="mono">${e(receipt.code)}</dd></div>
<div><dt>${e(t.format)}</dt><dd class="mono">v${e(String(receipt.version))}</dd></div>
</dl></section>
<section aria-labelledby="c-h"><h2 id="c-h">${ICONS.check}${e(t.commitments)}${count(receipt.commitments.length)}</h2>${commitments}</section>
<section aria-labelledby="k-h"><h2 id="k-h">${ICONS.shield}${e(t.tactics)}${count(receipt.tactics.length)}</h2>${tactics}</section>
<section aria-labelledby="x-h"><h2 id="x-h">${ICONS.whisper}${e(t.timeline)}</h2>${timeline}</section>
<footer>${ICONS.alert}<p>${e(t.disclaimer)}</p></footer>
</main></body></html>`;
}

/** One body for every unknown, malformed or expired code (no oracle for guessing). */
export const NOT_FOUND_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Not found</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">
<h1>Receipt not found</h1><p>This code does not exist or has expired. / Kode ini tidak ada atau sudah kedaluwarsa.</p></body></html>`;

const TOO_MANY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Too many requests</title></head><body><p>Too many requests. Try again in a minute. / Terlalu banyak permintaan, coba lagi sebentar lagi.</p></body></html>`;

/** Fixed-window request counter per client IP. */
export class IpRateLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts the request; false when the IP is over the limit in the current window. */
  allow(ip: string): boolean {
    const now = this.now();
    if (this.hits.size > 10_000) {
      for (const [key, entry] of this.hits) if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
    const entry = this.hits.get(ip);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      this.hits.set(ip, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Client IP for rate limiting. Only `X-Real-IP` is read (nginx sets it to `$remote_addr`, the real
 * client IP after Cloudflare's real_ip module) and only when the TCP peer is a trusted proxy:
 * loopback, or any peer with `trustProxy` (TRUST_PROXY=1: the port is published on 127.0.0.1
 * only, but podman pasta may show the peer as a non-loopback address). `X-Forwarded-For` and
 * `CF-Connecting-IP` are never read: a client can put anything in them.
 */
export function clientIp(req: Request, trustProxy = false): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!trustProxy && !LOOPBACK.has(peer)) return peer;
  return req.get("x-real-ip")?.trim() || peer;
}

/** TRUST_PROXY=1 (set in the deployment; see deploy/README.md). */
export const trustProxyFromEnv = (): boolean => process.env.TRUST_PROXY === "1";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
};

export const RECEIPT_RATE_LIMIT = 20;
export const RECEIPT_RATE_WINDOW_MS = 60_000;

/** GET /r/:code — the receipt page. */
export function receiptRouter(
  store: ReceiptStore,
  limiter = new IpRateLimiter(RECEIPT_RATE_LIMIT, RECEIPT_RATE_WINDOW_MS),
  trustProxy = trustProxyFromEnv(),
): Router {
  const router = Router();
  let peerLogged = false;
  router.get("/r/:code", (req: Request, res: Response) => {
    res.set(SECURITY_HEADERS);
    if (!peerLogged) {
      // Once per process: lets the deployment check which peer the reverse proxy appears as.
      peerLogged = true;
      const realIp = req.get("x-real-ip") ? "present" : "absent";
      console.log(`[receipt] first request: peer=${req.socket.remoteAddress ?? "unknown"} trustProxy=${trustProxy} x-real-ip=${realIp}`);
    }
    if (!limiter.allow(clientIp(req, trustProxy))) {
      res.status(429).set("Retry-After", "60").type("html").send(TOO_MANY_HTML);
      return;
    }
    const code = typeof req.params.code === "string" ? req.params.code : undefined;
    store
      .get(code)
      .then((receipt) => {
        if (!receipt) res.status(404).type("html").send(NOT_FOUND_HTML);
        else res.status(200).type("html").send(renderReceipt(receipt));
      })
      .catch((err: unknown) => {
        console.error(`[receipt] page failed: ${(err as Error).message}`);
        res.status(404).type("html").send(NOT_FOUND_HTML);
      });
  });
  return router;
}
