'use strict';

const http = require('node:http');
const sharp = require('sharp');

// Keep RAM low inside Railway's 0.5 GB / 1 vCPU service
sharp.cache(false);
sharp.concurrency(1);

const PORT = Number(process.env.PORT) || 3000;

// Exact constants from scripts/generate_posters.py
const W = 500;
const H = 750;
const WEBP_QUALITY = 82;
const PILL_FONT_SCALE = 0.95;

const scale95 = (v) => Math.round(v * PILL_FONT_SCALE);

const PILL_FONT_SIZE = Math.max(11, scale95(Math.round(H * 0.062))); // 44px
const PILL_PAD_X = scale95(W * 0.06);                                // 28px
const PILL_H = Math.max(16, scale95(Math.round(H * 0.104)));         // 74px
const PILL_R = Math.max(4, scale95(Math.round(H * (22.0 / 750.0)))); // 21px
const PILL_MAX_W = W * 0.92;                                         // 460px

const META_FONT_SIZE = Math.max(11, scale95(Math.round(H * 0.059))); // 42px
const INTER_CAP_RATIO = 0.727;
const META_CAP_H = META_FONT_SIZE * INTER_CAP_RATIO;                 // ~30.5px
const STAR_SIZE = Math.max(1, Math.round(META_CAP_H * 0.92));        // 28px
const STAR_GAP = Math.max(2, Math.round(STAR_SIZE * 0.42));          // 12px
const SHADOW_OFFSET = Math.max(1, Math.round(H * 0.0028));           // 2px
const SHADOW_BLUR = Math.max(1.2, H * 0.0035);                       // 2.625px

const LOGO_MAX_W = Math.round(W * 0.78);                             // 390px
const LOGO_MAX_H = Math.round(H * 0.20);                             // 150px
const GAP_ABOVE_TEXT = H * 0.025;                                    // 18.75px
const TITLE_MIN_TOP = Math.round(H * 0.14);                          // 105px

const CACHE_HEADER = 'public, max-age=604800, s-maxage=604800, stale-while-revalidate=86400';
const TMDB_PATH_RE = /^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}\.(jpg|jpeg|png|webp)$/i;
const HEX_RE = /^#?([0-9a-f]{6})$/i;

const GENRE_SHORT_MAP = {
  'science fiction': 'Sci-Fi',
  'sci-fi & fantasy': 'Sci-Fi',
  'sci-fi': 'Sci-Fi',
  'documentary': 'Doc',
  'action & adventure': 'Action',
  'war & politics': 'War',
  'reality tv': 'Reality',
  'reality': 'Reality',
  'tv movie': 'Movie',
  'news': 'News',
  'talk': 'Talk',
  'kids': 'Kids',
  'soap': 'Soap',
};

const SCRIPT_TITLE_GENRES = new Set(['comedy', 'family', 'romance']);
const SERIF_TITLE_GENRES = new Set(['drama', 'biography', 'history']);

// Concurrency queue for 0.5 GB container stability
const MAX_CONCURRENT = 2;
const MAX_QUEUE = 24;
let activeCount = 0;
const waitQueue = [];

function acquireSlot() {
  if (activeCount < MAX_CONCURRENT) {
    activeCount++;
    return Promise.resolve();
  }
  if (waitQueue.length >= MAX_QUEUE) {
    return Promise.reject(Object.assign(new Error('Worker busy'), { status: 503 }));
  }
  return new Promise((resolve) => waitQueue.push(resolve));
}

function releaseSlot() {
  const next = waitQueue.shift();
  if (next) next();
  else activeCount = Math.max(0, activeCount - 1);
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortGenreLabel(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  return GENRE_SHORT_MAP[cleaned.toLowerCase()] || cleaned;
}

// Accurate per-character advance table for Inter (Bold / SemiBold)
function estimateInterWidth(text, fontSize, weight = 600, tracking = 0) {
  const wMul = weight >= 700 ? 1.03 : 1.0;
  let units = 0;
  for (const ch of text) {
    if (ch === ' ') units += 0.27;
    else if ('ilI|!.,:;\'`'.includes(ch)) units += 0.27;
    else if ('jtfr()[]/-'.includes(ch)) units += 0.38;
    else if ('•·'.includes(ch)) units += 0.34;
    else if ('MW'.includes(ch)) units += 0.92;
    else if ('mw'.includes(ch)) units += 0.84;
    else if ('OQCGD'.includes(ch)) units += 0.74;
    else if (ch >= 'A' && ch <= 'Z') units += 0.67;
    else if (ch >= '0' && ch <= '9') units += 0.61;
    else if (ch === '#') units += 0.66;
    else if ('abdeghknopquvxyz'.includes(ch)) units += 0.57;
    else if ('cs'.includes(ch)) units += 0.53;
    else units += 0.56;
  }
  const extra = Math.max(0, text.length - 1) * tracking;
  return units * fontSize * wMul + extra;
}

function rgbToHls(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, l, s: 0 };
  const d = max - min;
  const s = l <= 0.5 ? d / (max + min) : d / (2 - max - min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h / 6, l, s };
}

function hlsToHex(h, l, s) {
  const hue2rgb = (m1, m2, hv) => {
    let t = hv % 1;
    if (t < 0) t += 1;
    if (t < 1 / 6) return m1 + (m2 - m1) * 6 * t;
    if (t < 1 / 2) return m2;
    if (t < 2 / 3) return m1 + (m2 - m1) * (2 / 3 - t) * 6;
    return m1;
  };
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
    const m1 = 2 * l - m2;
    r = hue2rgb(m1, m2, h + 1 / 3);
    g = hue2rgb(m1, m2, h);
    b = hue2rgb(m1, m2, h - 1 / 3);
  }
  const toHex = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

// 12-color Median Cut matching generate_posters.py::sample_pastel_badge_colors
async function samplePastelBadgeColor(imageBuffer) {
  const MONO_FALLBACK = '#D6D9DF';
  const { data, info } = await sharp(imageBuffer)
    .resize(80, 120, { fit: 'inside' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixels = [];
  for (let i = 0; i < data.length; i += info.channels) {
    pixels.push([data[i], data[i + 1], data[i + 2]]);
  }
  if (!pixels.length) return MONO_FALLBACK;

  // Median-cut split into 12 buckets
  let buckets = [pixels];
  while (buckets.length < 12) {
    let splitIdx = -1;
    let bestSpan = -1;
    let bestChannel = 0;
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      if (b.length < 2) continue;
      let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
      for (const p of b) {
        if (p[0] < rMin) rMin = p[0]; if (p[0] > rMax) rMax = p[0];
        if (p[1] < gMin) gMin = p[1]; if (p[1] > gMax) gMax = p[1];
        if (p[2] < bMin) bMin = p[2]; if (p[2] > bMax) bMax = p[2];
      }
      const rSpan = rMax - rMin;
      const gSpan = gMax - gMin;
      const bSpan = bMax - bMin;
      const span = Math.max(rSpan, gSpan, bSpan);
      if (span > bestSpan) {
        bestSpan = span;
        splitIdx = i;
        bestChannel = rSpan >= gSpan && rSpan >= bSpan ? 0 : (gSpan >= bSpan ? 1 : 2);
      }
    }
    if (splitIdx === -1 || bestSpan <= 0) break;
    const target = buckets.splice(splitIdx, 1)[0];
    target.sort((a, b) => a[bestChannel] - b[bestChannel]);
    const mid = target.length >> 1;
    buckets.push(target.slice(0, mid), target.slice(mid));
  }

  let bestHue = null;
  let bestSat = 0;
  let bestScore = -1;

  for (const b of buckets) {
    if (!b.length) continue;
    let rSum = 0, gSum = 0, bSum = 0;
    for (const p of b) { rSum += p[0]; gSum += p[1]; bSum += p[2]; }
    const r = rSum / b.length;
    const g = gSum / b.length;
    const bl = bSum / b.length;
    const { h, l, s } = rgbToHls(r, g, bl);
    if (l < 0.12 || l > 0.90 || s < 0.18) continue;
    const score = s * Math.pow(b.length, 0.35);
    if (score > bestScore) {
      bestScore = score;
      bestHue = h;
      bestSat = s;
    }
  }

  if (bestHue === null) return MONO_FALLBACK;

  const bgS = Math.min(Math.max(bestSat, 0.70), 0.85);
  const hueDeg = bestHue * 360.0;
  const bgL = (hueDeg >= 200.0 && hueDeg <= 305.0) ? 0.74 : 0.68;
  return hlsToHex(bestHue, bgL, bgS);
}

function buildStarPolygon(cx, cy, size) {
  const outerR = size * 0.48;
  const innerR = outerR * 0.40;
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const rad = ((-90 + i * 36) * Math.PI) / 180;
    const r = i % 2 === 0 ? outerR : innerR;
    pts.push(`${(cx + r * Math.cos(rad)).toFixed(2)},${(cy + r * Math.sin(rad)).toFixed(2)}`);
  }
  return pts.join(' ');
}

function resolveTitleStyle(genre) {
  const g = (genre || '').trim().toLowerCase();
  if (SCRIPT_TITLE_GENRES.has(g)) {
    return { key: 'lobster', family: 'Lobster, Inter, DejaVu Sans, sans-serif', tracking: 0.5, upper: false, startSize: scale95(Math.round(H * 0.088)) };
  }
  if (SERIF_TITLE_GENRES.has(g)) {
    return { key: 'playfair', family: 'Playfair Display, Georgia, Inter, serif', tracking: 2.5, upper: false, startSize: scale95(Math.round(H * 0.088)) };
  }
  return { key: 'bebas', family: 'Bebas Neue, Inter, DejaVu Sans, sans-serif', tracking: 5.0, upper: true, startSize: scale95(Math.round(H * 0.115)) };
}

function wrapTitleTwoLines(text, fontSize, tracking, maxW) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { lines: [], fits: true };
  const measure = (s) => estimateInterWidth(s, fontSize, 700, tracking);
  if (measure(text) <= maxW) return { lines: [text], fits: true };
  if (words.length === 1) return { lines: [text], fits: false };

  let best = null;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const l1 = words.slice(0, i).join(' ');
    const l2 = words.slice(i).join(' ');
    const w1 = measure(l1);
    const w2 = measure(l2);
    if (w1 <= maxW && w2 <= maxW) {
      const diff = Math.abs(w1 - w2);
      if (diff < bestDiff) { bestDiff = diff; best = [l1, l2]; }
    }
  }
  if (best) return { lines: best, fits: true };

  let bestMax = Infinity;
  let fallback = [words[0], words.slice(1).join(' ')];
  for (let i = 1; i < words.length; i++) {
    const l1 = words.slice(0, i).join(' ');
    const l2 = words.slice(i).join(' ');
    const m = Math.max(measure(l1), measure(l2));
    if (m < bestMax) { bestMax = m; fallback = [l1, l2]; }
  }
  return { lines: fallback, fits: false };
}

function buildVignetteAndGradientSvg(keepMode) {
  const gradStart = keepMode ? '76%' : '52%';
  const gradEndOpacity = keepMode ? '0.7216' : '0.9412'; // 184/255 vs 240/255
  return Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="ahTopVig" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#000000" stop-opacity="0.1804"/>
      <stop offset="18%" stop-color="#000000" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="ahBotGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="${gradStart}" stop-color="#000000" stop-opacity="0"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="${gradEndOpacity}"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${W}" height="${H}" fill="url(#ahTopVig)"/>
  <rect x="0" y="0" width="${W}" height="${H}" fill="url(#ahBotGrad)"/>
</svg>`);
}

function buildUiSvg({ badge, pillColor, genre, rating, titleText, hasLogo, keepMode }) {
  const centerY = H * (keepMode ? 0.945 : 0.915);
  const textTopY = centerY - META_CAP_H / 2;
  const parts = [];

  // 1. Optional custom fallback title (Stamp Mode only, when no PNG logo is supplied)
  if (!keepMode && !hasLogo && titleText) {
    const style = resolveTitleStyle(genre);
    const cleaned = titleText.replace(/\s+/g, ' ').trim();
    const display = style.upper ? cleaned.toUpperCase() : cleaned;
    const minSize = Math.max(13, scale95(Math.round(H * 0.044))); // 31px
    const maxW = W * 0.86;
    const maxH = H * 0.22;

    let chosenSize = minSize;
    let chosenLines = [display];
    for (let sz = style.startSize; sz >= minSize; sz -= 2) {
      const { lines, fits } = wrapTitleTwoLines(display, sz, style.tracking, maxW);
      if (!fits) continue;
      const lineGap = lines.length > 1 ? Math.round(sz * 0.14) : 0;
      const totalH = lines.length * (sz * 0.78) + lineGap * (lines.length - 1);
      if (totalH <= maxH) {
        chosenSize = sz;
        chosenLines = lines;
        break;
      }
    }

    const lineH = chosenSize * 0.78;
    const lineGap = chosenLines.length > 1 ? Math.round(chosenSize * 0.14) : 0;
    const totalH = chosenLines.length * lineH + lineGap * (chosenLines.length - 1);
    const startY = Math.max(TITLE_MIN_TOP, textTopY - GAP_ABOVE_TEXT - totalH);

    parts.push('<g filter="url(#ahTitleShadow)">');
    chosenLines.forEach((ln, idx) => {
      const baselineY = startY + idx * (lineH + lineGap) + lineH;
      parts.push(
        `<text x="${W / 2}" y="${baselineY.toFixed(1)}" text-anchor="middle" ` +
        `font-family="${style.family}" font-size="${chosenSize}" font-weight="700" ` +
        `letter-spacing="${style.tracking}" fill="#FFFFFF">${escapeXml(ln)}</text>`
      );
    });
    parts.push('</g>');
  }

  // 2. Bottom centered Genre ★ Rating line (42px Inter SemiBold, 172/255 white, blurred drop shadow)
  const cleanGenre = shortGenreLabel(genre);
  const cleanRating = rating || '';
  if (cleanGenre || cleanRating) {
    const fill = 'rgba(255,255,255,0.6745)';
    const baselineY = (centerY + META_CAP_H / 2).toFixed(1);
    const fontAttrs = `font-family="Inter, DejaVu Sans, sans-serif" font-size="${META_FONT_SIZE}" font-weight="600" fill="${fill}"`;

    parts.push('<g filter="url(#ahMetaShadow)">');
    if (cleanGenre && cleanRating) {
      const gw = estimateInterWidth(cleanGenre, META_FONT_SIZE, 600);
      const rw = estimateInterWidth(cleanRating, META_FONT_SIZE, 600);
      const totalW = gw + STAR_GAP + STAR_SIZE + STAR_GAP + rw;
      const startX = (W - totalW) / 2;
      const starLeft = startX + gw + STAR_GAP;
      const starCx = starLeft + STAR_SIZE / 2;
      const starRight = starLeft + STAR_SIZE;

      // Anchor Genre to the LEFT of the star and Rating to the RIGHT so they can NEVER collide
      parts.push(`<text x="${(starLeft - STAR_GAP).toFixed(1)}" y="${baselineY}" text-anchor="end" ${fontAttrs}>${escapeXml(cleanGenre)}</text>`);
      parts.push(`<polygon points="${buildStarPolygon(starCx, centerY, STAR_SIZE)}" fill="${fill}"/>`);
      parts.push(`<text x="${(starRight + STAR_GAP).toFixed(1)}" y="${baselineY}" text-anchor="start" ${fontAttrs}>${escapeXml(cleanRating)}</text>`);
    } else if (cleanRating) {
      const rw = estimateInterWidth(cleanRating, META_FONT_SIZE, 600);
      const totalW = STAR_SIZE + STAR_GAP + rw;
      const starLeft = (W - totalW) / 2;
      const starCx = starLeft + STAR_SIZE / 2;
      const starRight = starLeft + STAR_SIZE;

      parts.push(`<polygon points="${buildStarPolygon(starCx, centerY, STAR_SIZE)}" fill="${fill}"/>`);
      parts.push(`<text x="${(starRight + STAR_GAP).toFixed(1)}" y="${baselineY}" text-anchor="start" ${fontAttrs}>${escapeXml(cleanRating)}</text>`);
    } else {
      parts.push(`<text x="${W / 2}" y="${baselineY}" text-anchor="middle" ${fontAttrs}>${escapeXml(cleanGenre)}</text>`);
    }
    parts.push('</g>');
  }

  // 3. Top status pill (flush y=0, 74px tall, 21px bottom radius, 44px Inter Bold, #111111)
  if (badge) {
    const cleanBadge = badge.slice(0, 32);
    let fontSize = PILL_FONT_SIZE;
    let tw = estimateInterWidth(cleanBadge, fontSize, 700);
    while (tw + PILL_PAD_X * 2 > PILL_MAX_W && fontSize > 11) {
      fontSize -= 1;
      tw = estimateInterWidth(cleanBadge, fontSize, 700);
    }
    const tabW = Math.min(W, Math.round(tw + PILL_PAD_X * 2));
    const x0 = Math.floor((W - tabW) / 2);
    const x1 = x0 + tabW;
    const d = [
      `M ${x0},0`,
      `L ${x1},0`,
      `L ${x1},${PILL_H - PILL_R}`,
      `Q ${x1},${PILL_H} ${x1 - PILL_R},${PILL_H}`,
      `L ${x0 + PILL_R},${PILL_H}`,
      `Q ${x0},${PILL_H} ${x0},${PILL_H - PILL_R}`,
      'Z',
    ].join(' ');
    const capH = fontSize * INTER_CAP_RATIO;
    const textY = (PILL_H / 2 + capH / 2).toFixed(1);

    parts.push(`<path d="${d}" fill="${pillColor}"/>`);
    parts.push(
      `<text x="${(x0 + tabW / 2).toFixed(1)}" y="${textY}" text-anchor="middle" ` +
      `font-family="Inter, DejaVu Sans, sans-serif" font-size="${fontSize}" ` +
      `font-weight="700" fill="#111111">${escapeXml(cleanBadge)}</text>`
    );
  }

  return Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <filter id="ahMetaShadow" x="-15%" y="-15%" width="130%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="${SHADOW_BLUR.toFixed(2)}" result="blur"/>
      <feOffset in="blur" dx="${SHADOW_OFFSET}" dy="${SHADOW_OFFSET}" result="off"/>
      <feComponentTransfer in="off" result="dim">
        <feFuncA type="linear" slope="0.70"/>
      </feComponentTransfer>
      <feMerge>
        <feMergeNode in="dim"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <filter id="ahTitleShadow" x="-15%" y="-15%" width="130%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="5.2" result="blur"/>
      <feOffset in="blur" dx="0" dy="2" result="off"/>
      <feComponentTransfer in="off" result="dim">
        <feFuncA type="linear" slope="0.72"/>
      </feComponentTransfer>
      <feMerge>
        <feMergeNode in="dim"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
  </defs>
  ${parts.join('')}
</svg>`);
}

async function fetchImageBuffer(url, label) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'ah-poster-worker/3.0' },
  });
  if (!res.ok) {
    throw Object.assign(new Error(`${label} returned ${res.status}`), { status: 502 });
  }
  return Buffer.from(await res.arrayBuffer());
}

function normalizeRating(raw) {
  if (!raw) return '';
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 10) return '';
  return n.toFixed(1);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handlePoster(url, res) {
  const pathParam = (url.searchParams.get('path') || '').trim();
  const backdropParam = (url.searchParams.get('backdrop') || '').trim();
  const logoParam = (url.searchParams.get('logo') || '').trim();
  const badge = (url.searchParams.get('badge') || '').trim();
  const genre = (url.searchParams.get('genre') || '').trim();
  const rating = normalizeRating(url.searchParams.get('rating'));
  const titleText = (url.searchParams.get('title') || '').trim();
  const pillBgParam = (url.searchParams.get('pillBg') || '').trim();
  const keepParam = (url.searchParams.get('keep') || '').trim().toLowerCase();
  const keepMode = keepParam === '1' || keepParam === 'true';

  const useBackdrop = backdropParam && TMDB_PATH_RE.test(backdropParam);
  const usePoster = pathParam && TMDB_PATH_RE.test(pathParam);

  if (!useBackdrop && !usePoster) {
    return sendJson(res, 400, { error: 'Valid TMDB path or backdrop parameter required (e.g. /abc.jpg)' });
  }

  const baseUrl = useBackdrop
    ? `https://image.tmdb.org/t/p/w780${backdropParam}`
    : `https://image.tmdb.org/t/p/w500${pathParam}`;
  const validLogoUrl = !keepMode && logoParam && TMDB_PATH_RE.test(logoParam)
    ? `https://image.tmdb.org/t/p/w500${logoParam}`
    : null;

  await acquireSlot();
  try {
    const [baseRaw, logoRaw] = await Promise.all([
      fetchImageBuffer(baseUrl, 'TMDB base'),
      validLogoUrl
        ? fetchImageBuffer(validLogoUrl, 'TMDB logo').catch(() => null)
        : Promise.resolve(null),
    ]);

    const hexMatch = pillBgParam.match(HEX_RE);
    const pillColor = badge
      ? (hexMatch ? `#${hexMatch[1]}` : await samplePastelBadgeColor(baseRaw))
      : '#D6D9DF';

    const layers = [{ input: buildVignetteAndGradientSvg(keepMode), top: 0, left: 0 }];
    let hasLogo = false;

    if (logoRaw && !keepMode) {
      let trimmedLogo = logoRaw;
      try {
        trimmedLogo = await sharp(logoRaw).ensureAlpha().trim().png().toBuffer();
      } catch (_) {
        trimmedLogo = logoRaw;
      }

      const { data: logoPng, info: logoInfo } = await sharp(trimmedLogo)
        .ensureAlpha()
        .resize(LOGO_MAX_W, LOGO_MAX_H, { fit: 'inside' })
        .png()
        .toBuffer({ resolveWithObject: true });

      const centerY = H * 0.915;
      const textTopY = centerY - META_CAP_H / 2;
      const logoX = Math.floor((W - logoInfo.width) / 2);
      const logoY = Math.max(TITLE_MIN_TOP, Math.round(textTopY - GAP_ABOVE_TEXT - logoInfo.height));

      // Subtle blurred drop shadow matching _place_logo (opacity 150/255, blur 6px, offset_y 2px)
      const pad = 16;
      const shadowW = logoInfo.width + pad * 2;
      const shadowH = logoInfo.height + pad * 2;
      const alphaBuf = await sharp(logoPng)
        .extractChannel('alpha')
        .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .linear(150 / 255, 0)
        .blur(6)
        .raw()
        .toBuffer();

      const shadowPng = await sharp({
        create: { width: shadowW, height: shadowH, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .joinChannel(alphaBuf, { raw: { width: shadowW, height: shadowH, channels: 1 } })
        .png()
        .toBuffer();

      layers.push({ input: shadowPng, top: Math.max(0, logoY - pad + 2), left: Math.max(0, logoX - pad) });
      layers.push({ input: logoPng, top: logoY, left: logoX });
      hasLogo = true;
    }

    layers.push({
      input: buildUiSvg({
        badge,
        pillColor,
        genre,
        rating,
        titleText,
        hasLogo,
        keepMode,
      }),
      top: 0,
      left: 0,
    });

    const out = await sharp(baseRaw)
      .resize(W, H, { fit: 'cover', position: 'centre' })
      .composite(layers)
      .webp({ quality: WEBP_QUALITY, effort: 2 })
      .toBuffer();

    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Cache-Control': CACHE_HEADER,
      'Content-Length': String(out.length),
    });
    res.end(out);
  } finally {
    releaseSlot();
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/' || url.pathname === '/health') {
      const memMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
      return sendJson(res, 200, {
        service: 'ah-poster-worker',
        status: 'ok',
        active: activeCount,
        queued: waitQueue.length,
        memMB,
      });
    }

    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    if (url.pathname === '/poster') {
      return await handlePoster(url, res);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    if (status === 503) res.setHeader('Retry-After', '2');
    console.error('[ah-poster-worker]', status, err && err.message ? err.message : err);
    if (!res.headersSent) {
      return sendJson(res, status, { error: err && err.message ? err.message : 'Internal error' });
    }
    res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ah-poster-worker listening on :${PORT}`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
