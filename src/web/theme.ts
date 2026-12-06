/**
 * Shared look for the landing page and the receipt page: design tokens (light + dark via
 * prefers-color-scheme), base typography, focus ring and a few primitives. Plain CSS for a
 * <style> element (both CSPs allow `style-src 'unsafe-inline'`); system fonts only, no assets.
 */
export const THEME_CSS = `
:root{color-scheme:light dark;
--bg:#f6f5f2;--surface:#fff;--sunken:#efeee9;--ink:#16181b;--muted:#565d66;--line:#e2e0d9;
--accent:#0d6b63;--accent-ink:#fff;--accent-soft:#e1f0ed;
--ok:#16613a;--ok-soft:#e3f3e8;--warn:#93360f;--warn-soft:#fbede1;--danger:#b3261e;--danger-soft:#fbe9e7;
--whisper:#6f5300;--whisper-soft:#fbf3d9;--whisper-line:#e0c25c;
--radius:16px;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media(prefers-color-scheme:dark){:root{
--bg:#101214;--surface:#181b1f;--sunken:#1f2328;--ink:#ecebe6;--muted:#a4abb4;--line:#2c3137;
--accent:#5ccfc1;--accent-ink:#06201d;--accent-soft:#12302c;
--ok:#7fe0a5;--ok-soft:#14291c;--warn:#fdba8c;--warn-soft:#2e1e12;--danger:#ffaba3;--danger-soft:#341816;
--whisper:#f2d27c;--whisper-soft:#272110;--whisper-line:#6e5a1e}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-underline-offset:.18em}
a:hover{text-decoration-thickness:2px}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:6px}
code,.mono{font-family:var(--mono)}
code{font-size:.9em;background:var(--sunken);padding:.05rem .35rem;border-radius:6px}
.muted{color:var(--muted)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:1.25rem}
.eyebrow{margin:0;font-size:.75rem;letter-spacing:.09em;text-transform:uppercase;font-weight:650;color:var(--muted)}
.brand{display:inline-flex;align-items:center;gap:.5rem;font-weight:700;color:var(--ink);text-decoration:none;letter-spacing:-.01em}
.brand svg{width:1.6rem;height:1.6rem;color:var(--accent);flex:none}
.pill{display:inline-flex;align-items:center;gap:.4rem;padding:.2rem .7rem;border-radius:999px;font-size:.85rem;font-weight:650;line-height:1.5;background:var(--accent-soft);color:var(--accent)}
.pill svg{width:1em;height:1em;flex:none}
.pill.ok{background:var(--ok-soft);color:var(--ok)}.pill.warn{background:var(--warn-soft);color:var(--warn)}.pill.danger{background:var(--danger-soft);color:var(--danger)}
.pill.neutral{background:var(--sunken);color:var(--muted)}
.icon{width:1.25rem;height:1.25rem;flex:none}
.visually-hidden{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}`;

const svg = (body: string, cls = "icon"): string =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

/** Inline SVG icons (markup, not data: URLs, so they pass `default-src 'none'`). Decorative only. */
export const ICONS = {
  ear: svg('<path d="M6 8.5a6.5 6.5 0 1 1 13 0c0 6-6 6-6 10a3.5 3.5 0 1 1-7 0"/><path d="M15 8.5a2.5 2.5 0 0 0-5 0v1a2 2 0 1 1 0 4"/>', "logo"),
  phone: svg('<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/>'),
  globe: svg('<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'),
  whisper: svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 10h.01M12 10h.01M16 10h.01"/>'),
  receipt: svg('<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1z"/><path d="M16 8h-6M16 12h-6M13 16h-3"/>'),
  shield: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'),
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  alert: svg('<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>'),
  tag: svg('<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z"/><path d="M7 7h.01"/>'),
  clock: svg('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'),
  quote: svg('<path d="M3 21c3 0 7-1 7-8V5H3v7h4c0 4-2 5-4 5zM14 21c3 0 7-1 7-8V5h-7v7h4c0 4-2 5-4 5z"/>'),
} as const;
