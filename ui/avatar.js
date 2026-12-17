// Bot avatars — rakazo's avatar system, ported to plain SVG.
//
// Two rakazo art families are composed here:
//
//   silhouette  refs/rakazo/packages/core/src/avatars/bot-avatar-shapes.ts
//               (`SHIPPED_BOT_AVATAR_SHAPES`, 259-unit box) — 8 bodies
//   face        `SHIPPED_BOT_AVATAR_EYES` in the same file: bar eyes scaled to that
//               box "so every shape wears the same face"
//   shading     refs/rakazo/packages/core/src/avatars/logo-avatar-art.ts
//               (`logoAvatarPaint`: base 1.0 · light 1.12 · edge .96 · shadow .80 ·
//                flank .58 · deep .55; rim mixed 90% toward white)
//
// Both are Apache-2.0 and copied as *geometry and numbers only*. The seeding, the
// markup, the CSS and the composition are ours. Nothing is imported at runtime.

import { SHAPE_PATHS, SHAPE_KEYS, SHAPE_NAMES, SHAPE_VIEWBOX, SHAPE_EYES } from "/avatar-shapes.js";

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

// Deterministic identity: one silhouette, one colour, one blink phase per bot.
export function avatarIdentity(bot) {
  const seed = bot.id || bot.name || "bot";
  const h = hashStr(seed);
  const shapeKey =
    bot.avatarShape && SHAPE_PATHS[bot.avatarShape]
      ? bot.avatarShape
      : SHAPE_KEYS[h % SHAPE_KEYS.length];
  return {
    shapeKey,
    shapeName: SHAPE_NAMES[shapeKey] || shapeKey,
    color: bot.avatarColor || COLORS[(h >>> 4) % COLORS.length],
    blinkMs: 24000,
    blinkDelayMs: -Math.round(((h >>> 9) % 24000) * 1000) / 1000,
    tilt: ((h >>> 13) % 7) - 3, // −3° … +3°, a small head lean
  };
}

// One avatar, as SVG markup. `size` is the rendered box in CSS px.
export function avatarSvg(bot, { size = 30, interactive = true } = {}) {
  const id = avatarIdentity(bot);
  const uid = (bot.id || "x").replace(/[^a-zA-Z0-9_-]/g, "").slice(-12) || "x";
  const body = SHAPE_PATHS[id.shapeKey];
  const p = {
    base: shade(id.color, 1),
    light: shade(id.color, 1.12),
    edge: shade(id.color, 0.96),
    shadow: shade(id.color, 0.8),
    flank: shade(id.color, 0.58),
    deep: shade(id.color, 0.55),
    rim: rimOf(id.color),
  };
  const eyes = SHAPE_EYES;
  const eyeRects = [eyes.leftCx, eyes.rightCx].map((cx) => ({
    x: cx - eyes.width / 2,
    y: eyes.cy - eyes.height / 2,
    w: eyes.width,
    h: eyes.height,
    rx: eyes.width / 2,
  }));
  const eyeOrigin = `${(eyes.leftCx + eyes.rightCx) / 2}px ${eyes.cy}px`;
  const motion = interactive && size >= 24;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${SHAPE_VIEWBOX}" width="${size}" height="${size}"
  class="bot-avatar" data-shape="${id.shapeKey}" data-motion="${motion}" role="img"
  aria-label="${(bot.name || "bot").replace(/"/g, "")} · ${id.shapeName}">
  <defs>
    <radialGradient id="ab-${uid}" cx="57%" cy="30%" r="76%">
      <stop offset="0" stop-color="${p.light}"/><stop offset="1" stop-color="${p.base}"/>
    </radialGradient>
    <linearGradient id="ag-${uid}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${p.shadow}"/><stop offset="1" stop-color="${p.flank}"/>
    </linearGradient>
    <linearGradient id="ar-${uid}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${p.rim}" stop-opacity=".9"/>
      <stop offset=".55" stop-color="${p.rim}" stop-opacity="0"/>
    </linearGradient>
    <filter id="af-${uid}" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="6" stdDeviation="7" flood-color="#000" flood-opacity=".38"/>
    </filter>
    <style>
      .bot-avatar .ba-eye{transform-origin:${eyeOrigin}}
      .bot-avatar[data-motion="true"] .ba-eye{animation:ba-blink ${id.blinkMs}ms ease-in-out ${id.blinkDelayMs}ms infinite}
      @keyframes ba-blink{
        0%,17.08%{transform:scaleY(1)}17.29%,17.37%{transform:scaleY(.62)}17.75%,48%{transform:scaleY(1)}
        48.12%,48.2%{transform:scaleY(.62)}48.58%,83.5%{transform:scaleY(1)}
        83.62%,83.7%{transform:scaleY(.62)}84.1%,100%{transform:scaleY(1)}}
      .bot-avatar[data-motion="true"] .ba-body{animation:ba-breathe 7s ease-in-out infinite}
      @keyframes ba-breathe{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}
      @media (prefers-reduced-motion: reduce){.bot-avatar *{animation:none!important}}
    </style>
  </defs>
  <g class="ba-body" style="transform-origin:114px 130px">
    <path d="${body}" fill="url(#ag-${uid})" filter="url(#af-${uid})"/>
    <path d="${body}" fill="url(#ab-${uid})"/>
    <path d="${body}" fill="url(#ar-${uid})"/>
  </g>
  <g transform="rotate(${id.tilt} ${(eyes.leftCx + eyes.rightCx) / 2} ${eyes.cy})">
    <g class="ba-eye">
      ${eyeRects
        .map(
          (r) =>
            `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="${r.rx}" fill="#20242b"/>`
        )
        .join("")}
    </g>
  </g>
</svg>`;
}

// For <img> spots (anywhere markup cannot be injected).
export function avatarDataUri(bot, size = 30) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(avatarSvg(bot, { size, interactive: false }))}`;
}

export { SHAPE_KEYS, SHAPE_NAMES };
