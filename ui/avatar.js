// Bot avatars — rakazo's "logo avatar" system, ported to plain SVG.
//
// Structure (from refs/rakazo packages/core/src/avatars/logo-avatar-art.ts and
// packages/ui-web/src/logo-avatar.tsx, Apache-2.0, read-only reference):
//   viewBox 0 0 100 100
//   plate  : rect 100x100 rx 23, 1px outline stroke
//   body   : blob silhouette + two hands, translated down by LOGO_AVATAR_BODY_Y (9)
//   eyes   : two ellipses 10.4 x 16 at cx 40.5 / 59.5, cy 40, plus a glint
//   shading: base 1.0 · light 1.12 · edge .96 · shadow .80 · flank .58 · deep .55
//   rim    : the body colour mixed 90% toward white
//
// Numbers and path geometry are taken from that source; the implementation, the
// per-bot identity seeding and the CSS are ours.

const VIEWBOX = "0 0 100 100";
const BODY_Y = 9;
const EYES = { w: 10.4, h: 16, left: 40.5, right: 59.5, cy: 40 };

const BODY_PATH =
  "M-1.759 76.330C0.959 69.782 7.117 63.647 10.602 56.566C14.086 49.486 14.898 41.460 17.063 33.747C19.227 26.034 22.744 18.634 28.465 13.175C34.186 7.716 42.110 4.197 50.032 4.183C57.954 4.169 65.874 7.660 71.581 13.121C77.288 18.582 80.783 26.014 82.945 33.732C85.107 41.449 85.935 49.451 89.402 56.543C92.869 63.634 98.975 69.814 101.767 76.305L108 108H-8Z";
const LEFT_HAND = "M-2 74C7 68 22 75 26 83C31 93 26 102 19 107H-2Z";
const RIGHT_HAND = "M102 73C92 68 78 75 74 83C69 93 74 102 81 107H102Z";

// Bot body colours. Distinct enough to tell bots apart at 30px.
const COLORS = [
  "#e35b4f", "#f0a03c", "#e8578f", "#8f6ff0", "#4aa8e0", "#3fb98a",
  "#d8c04a", "#d9705a", "#7c8ef0", "#5ec9d6", "#c86fd6", "#9db45c",
];

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function rgbOf(hex) {
  const full = hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex;
  return [1, 3, 5].map((i) => parseInt(full.slice(i, i + 2), 16));
}

function shade(hex, factor) {
  return (
    "#" +
    rgbOf(hex)
      .map((v) =>
        Math.max(0, Math.min(255, Math.round(v * factor)))
          .toString(16)
          .padStart(2, "0")
      )
      .join("")
  );
}

function rimOf(hex) {
  return (
    "#" +
    rgbOf(hex)
      .map((v) => Math.round(v + (255 - v) * 0.9).toString(16).padStart(2, "0"))
      .join("")
  );
}

// Deterministic per-bot identity: colour, blink variant, blink delay, head lean.
export function avatarIdentity(bot) {
  const seed = bot.id || bot.name || "bot";
  const h = hashStr(seed);
  const color = bot.avatarColor || COLORS[h % COLORS.length];
  return {
    color,
    blink: "three",
    blinkMs: 24000,
    blinkDelayMs: -Math.round(((h >>> 5) % 24000) * 1000) / 1000,
    side: (h >>> 3) % 2 ? 1 : -1,
  };
}

// A self-contained SVG. Rendered inline wherever an avatar is needed.
export function avatarSvg(bot, { size = 30, interactive = true } = {}) {
  const id = avatarIdentity(bot);
  const uid = (bot.id || "x").replace(/[^a-zA-Z0-9_-]/g, "").slice(-12);
  const plate = "#121212";
  const ink = "#20242b";
  const p = {
    base: shade(id.color, 1),
    light: shade(id.color, 1.12),
    edge: shade(id.color, 0.96),
    shadow: shade(id.color, 0.8),
    flank: shade(id.color, 0.58),
    deep: shade(id.color, 0.55),
    rim: rimOf(id.color),
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${VIEWBOX}" width="${size}" height="${size}"
  class="bot-avatar" data-motion="${interactive && size >= 24}" role="img"
  aria-label="${(bot.name || "bot").replace(/"/g, "")}">
  <defs>
    <clipPath id="pa-${uid}"><rect width="100" height="100" rx="23"/></clipPath>
    <radialGradient id="pb-${uid}" cx="57%" cy="30%" r="76%">
      <stop offset="0" stop-color="${p.light}"/><stop offset="1" stop-color="${p.base}"/>
    </radialGradient>
    <linearGradient id="pf-${uid}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${p.shadow}"/><stop offset="1" stop-color="${p.flank}"/>
    </linearGradient>
    <linearGradient id="ph-${uid}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${p.edge}"/><stop offset="1" stop-color="${p.deep}"/>
    </linearGradient>
    <linearGradient id="pr-${uid}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${p.rim}" stop-opacity=".85"/>
      <stop offset=".55" stop-color="${p.rim}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="pe-${uid}" x1="0" y1="0" x2=".8" y2="1">
      <stop offset="0" stop-color="${ink}" stop-opacity=".8"/>
      <stop offset=".35" stop-color="${ink}"/>
      <stop offset="1" stop-color="${ink}"/>
    </linearGradient>
    <style>
      .bot-avatar[data-motion="true"] .ba-eye{animation:ba-blink ${id.blinkMs}ms ease-in-out ${id.blinkDelayMs}ms infinite}
      @keyframes ba-blink{
        0%,17.08%{transform:scaleY(1)}17.29%,17.37%{transform:scaleY(.06)}17.75%,48%{transform:scaleY(1)}
        48.12%,48.2%{transform:scaleY(.06)}48.58%,83.5%{transform:scaleY(1)}
        83.62%,83.7%{transform:scaleY(.06)}84.1%,100%{transform:scaleY(1)}}
      .bot-avatar[data-motion="true"] .ba-body{animation:ba-breathe 6s ease-in-out infinite}
      @keyframes ba-breathe{0%,100%{transform:translateY(0)}50%{transform:translateY(-1.2px)}}
      @media (prefers-reduced-motion: reduce){.bot-avatar *{animation:none!important}}
    </style>
  </defs>
  <g clip-path="url(#pa-${uid})">
    <rect width="100" height="100" rx="23" fill="${plate}"/>
    <g class="ba-body" transform="translate(0 ${BODY_Y})">
      <path d="${LEFT_HAND}" fill="url(#ph-${uid})"/>
      <path d="${RIGHT_HAND}" fill="url(#ph-${uid})"/>
      <path d="${BODY_PATH}" fill="url(#pf-${uid})"/>
      <path d="${BODY_PATH}" fill="url(#pb-${uid})"/>
      <path d="${BODY_PATH}" fill="url(#pr-${uid})"/>
      ${[EYES.left, EYES.right]
        .map(
          (cx, i) => `
      <g class="ba-eye" style="transform-origin:${cx}px ${EYES.cy}px">
        <ellipse cx="${cx}" cy="${EYES.cy}" rx="${EYES.w / 2}" ry="${EYES.h / 2}" fill="url(#pe-${uid})"/>
        <ellipse class="ba-glint" cx="${cx - 1.2}" cy="${EYES.cy - 3.6}" rx="1.4" ry="2.2" fill="#fff" opacity=".15"/>
      </g>`
        )
        .join("")}
    </g>
  </g>
  <rect x=".5" y=".5" width="99" height="99" rx="22.5" fill="none" stroke="#f5f5f5" stroke-opacity=".10"/>
</svg>`;
}

// Data URI for places that need an <img> (e.g. the thread header pill).
export function avatarDataUri(bot, size = 30) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(avatarSvg(bot, { size, interactive: false }))}`;
}
