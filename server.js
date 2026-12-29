'use strict';

const http = require('node:http');
const sharp = require('sharp');

// Keep RAM footprint small inside Railway's 0.5 GB / 1 vCPU service
sharp.cache(false);
sharp.concurrency(1);

const PORT = Number(process.env.PORT) || 3000;
const W = 500;
const H = 750;

// Original Afternoon Heavy layout specs (500x750)
const PILL_H = 52;
const PILL_R = 22;
const PILL_FONT_SIZE = 24;
const META_FONT_SIZE = 23;
const INTER_CAP_RATIO = 0.727;
const META_Y = Math.round(H * 0.915); // 686px
const LOGO_MAX_W = Math.round(W * 0.78); // 390px
const LOGO_MAX_H = Math.round(H * 0.20); // 150px
const LOGO_GAP = Math.round(H * 0.025); // 19px above meta line

const CACHE_HEADER = 'public, max-age=604800, s-maxage=604800, stale-while-revalidate=86400';
const TMDB_PATH_RE = /^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}\.(jpg|jpeg|png|webp)$/i;
const HEX_RE = /^#?([0-9a-f]{6})$/i;

// Lightweight queue so bursts from Nuvio don't spike RAM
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
  if (next) {
    next(); // keep activeCount unchanged while handing slot to next job
  } else {
    activeCount = Math.max(0, activeCount - 1);
  }
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Fast character-width estimate for Inter (avoids needing a canvas/font measurer)
function estimateTextWidth(text, fontSize, weight = 600, letterSpacing = 0) {
  const wFactor = weight >= 700 ? 1.05 : weight >= 600 ? 1.02 : 1.0;
  let units = 0;
  for (const ch of text) {
    if ('ilIjft1.,:;\'!| '.includes(ch)) units += ch === ' ' ? 0.28 : 0.29;
    else if ('r()-/'.includes(ch)) units += 0.39;
    else if ('MW'.includes(ch)) units += 0.90;
    else if ('mw'.includes(ch)) units += 0.80;
    else if (ch >= 'A' && ch <= 'Z') units += 0.67;
    else if (ch >= '0' && ch <= '9') units += 0.62;
    else if (ch === '#') units += 0.65;
    else if (ch === '•' || ch === '·') units += 0.32;
    else units += 0.55;
  }
  const extra = Math.max(0, text.length - 1) * letterSpacing;
  return units * fontSize * wFactor + extra;
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
      case g: h = ((b - r) / d + 2) / 6; break;
      default: h = ((r - g) / d + 4) / 6; break;
    }
  }
  return { h: h * 360, s, l };
}

function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0, g1 = 0, b1 = 0;
  if (hp < 1) { r1 = c; g1 = x; }
  else if (hp < 2) { r1 = x; g1 = c; }
  else if (hp < 3) { g1 = c; b1 = x; }
  else if (hp < 4) { g1 = x; b1 = c; }
  else if (hp < 5) { r1 = x; b1 = c; }
  else { r1 = c; b1 = x; }
  const m = l - c / 2;
  const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

// Fast 12-cluster hue quantization on a 40x60 sample -> vivid pastel-accent tuned for #111111 text
async function extractAdaptivePillColor(imageBuffer) {
  const { data, info } = await sharp(imageBuffer)
    .resize(40, 60, { fit: 'cover' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const bins = Array.from({ length: 12 }, () => ({
    count: 0,
    satSum: 0,
    rSum: 0,
    gSum: 0,
    bSum: 0,
  }));

  const step = info.channels;
  for (let i = 0; i < data.length; i += step) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const { h, s, l } = rgbToHsl(r, g, b);
    if (l < 0.14 || l > 0.88 || s < 0.16) continue;
    const idx = Math.floor(h / 30) % 12;
    const bin = bins[idx];
    bin.count++;
    bin.satSum += s;
    bin.rSum += r;
    bin.gSum += g;
    bin.bSum += b;
  }

  let best = null;
  let bestScore = 0;
  for (const bin of bins) {
    if (bin.count < 8) continue;
    const avgSat = bin.satSum / bin.count;
    // Favor vivid dominant hues without letting tiny stray specks win
    const score = Math.sqrt(bin.count) * (0.45 + avgSat * 1.6);
    if (score > bestScore) {
      bestScore = score;
      best = bin;
    }
  }

  if (!best) return '#F4C97A'; // warm neutral fallback for grayscale posters

  const avgR = best.rSum / best.count;
  const avgG = best.gSum / best.count;
  const avgB = best.bSum / best.count;
  const { h, s, l } = rgbToHsl(avgR, avgG, avgB);

  const clampedS = Math.min(0.85, Math.max(0.70, s * 1.15));
  const clampedL = Math.min(0.74, Math.max(0.67, l > 0.60 ? l : 0.70));
  return hslToHex(h, clampedS, clampedL);
}

function buildStarPolygon(cx, cy, outerR, innerR) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? outerR : innerR;
    pts.push(`${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`);
  }
  return pts.join(' ');
}

function wrapTitleLines(title, maxChars = 17) {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === 2) break;
    }
  }
  if (current && lines.length < 2) lines.push(current);
  return lines.slice(0, 2);
}

function buildGradientSvg() {
  return Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="ahBottomGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="52%" stop-color="#000000" stop-opacity="0"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.94"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${W}" height="${H}" fill="url(#ahBottomGrad)"/>
</svg>`);
}

function buildUiSvg({ badge, pillColor, genre, rating, fallbackTitle, hasLogo }) {
  const parts = [];
  const capH = META_FONT_SIZE * INTER_CAP_RATIO;

  // 1. Top status pill (flush top, bottom-only rounded corners, Title Case, #111111)
  if (badge) {
    const cleanBadge = badge.slice(0, 28);
    const estW = estimateTextWidth(cleanBadge, PILL_FONT_SIZE, 700, 0.15);
    const pillW = Math.min(430, Math.max(126, Math.round(estW + 46)));
    const x0 = Math.round((W - pillW) / 2);
    const x1 = x0 + pillW;
    const d = [
      `M ${x0},0`,
      `L ${x1},0`,
      `L ${x1},${PILL_H - PILL_R}`,
      `Q ${x1},${PILL_H} ${x1 - PILL_R},${PILL_H}`,
      `L ${x0 + PILL_R},${PILL_H}`,
      `Q ${x0},${PILL_H} ${x0},${PILL_H - PILL_R}`,
      'Z',
    ].join(' ');
    const textY = Math.round(PILL_H / 2 + PILL_FONT_SIZE * 0.34);

    parts.push(`<path d="${d}" fill="${pillColor}"/>`);
    parts.push(
      `<text x="${W / 2}" y="${textY}" text-anchor="middle" ` +
      `font-family="Inter, DejaVu Sans, sans-serif" font-size="${PILL_FONT_SIZE}" ` +
      `font-weight="700" letter-spacing="0.15" fill="#111111">${escapeXml(cleanBadge)}</text>`
    );
  }

  // 2. Optional fallback title (only when caller sends &title= with no &logo=)
  if (!hasLogo && fallbackTitle) {
    const lines = wrapTitleLines(fallbackTitle, 17);
    const titleSize = lines.length > 1 ? 38 : 42;
    const lineH = Math.round(titleSize * 1.12);
    const bottomY = Math.round(META_Y - capH - LOGO_GAP);
    const startY = bottomY - (lines.length - 1) * lineH;
    lines.forEach((line, idx) => {
      const ly = startY + idx * lineH;
      const esc = escapeXml(line);
      parts.push(
        `<text x="${W / 2}" y="${ly + 2}" text-anchor="middle" ` +
        `font-family="Inter, DejaVu Sans, sans-serif" font-size="${titleSize}" ` +
        `font-weight="700" letter-spacing="1.2" fill="rgba(0,0,0,0.62)">${esc}</text>`
      );
      parts.push(
        `<text x="${W / 2}" y="${ly}" text-anchor="middle" ` +
        `font-family="Inter, DejaVu Sans, sans-serif" font-size="${titleSize}" ` +
        `font-weight="700" letter-spacing="1.2" fill="rgba(255,255,255,0.95)">${esc}</text>`
      );
    });
  }

  // 3. Bottom centered Genre ★ Rating line (91.5% height, 67% white opacity, zero-blur shadow)
  const cleanGenre = genre ? genre.slice(0, 26).trim() : '';
  const cleanRating = rating || '';
  if (cleanGenre || cleanRating) {
    const starOuterD = capH * 0.92;
    const starOuterR = starOuterD / 2;
    const starInnerR = starOuterR * 0.41;
    const gap = 8;

    const genreW = cleanGenre ? estimateTextWidth(cleanGenre, META_FONT_SIZE, 600, 0.2) : 0;
    const ratingW = cleanRating ? estimateTextWidth(cleanRating, META_FONT_SIZE, 600, 0.2) : 0;

    let totalW = 0;
    if (cleanGenre && cleanRating) totalW = genreW + gap + starOuterD + gap + ratingW;
    else if (cleanRating) totalW = starOuterD + gap + ratingW;
    else totalW = genreW;

    let cursorX = (W - totalW) / 2;
    const metaFill = 'rgba(255,255,255,0.67)';
    const metaShadow = 'rgba(0,0,0,0.65)';
    const fontAttrs = `font-family="Inter, DejaVu Sans, sans-serif" font-size="${META_FONT_SIZE}" font-weight="600" letter-spacing="0.2"`;

    if (cleanGenre) {
      const gx = cursorX.toFixed(1);
      const escG = escapeXml(cleanGenre);
      parts.push(`<text x="${gx}" y="${META_Y + 1.5}" ${fontAttrs} fill="${metaShadow}">${escG}</text>`);
      parts.push(`<text x="${gx}" y="${META_Y}" ${fontAttrs} fill="${metaFill}">${escG}</text>`);
      cursorX += genreW + gap;
    }

    if (cleanRating) {
      const starCx = cursorX + starOuterR;
      const starCy = META_Y - capH / 2;
      const shadowPts = buildStarPolygon(starCx, starCy + 1.5, starOuterR, starInnerR);
      const starPts = buildStarPolygon(starCx, starCy, starOuterR, starInnerR);
      parts.push(`<polygon points="${shadowPts}" fill="${metaShadow}"/>`);
      parts.push(`<polygon points="${starPts}" fill="${metaFill}"/>`);
      cursorX += starOuterD + gap;

      const rx = cursorX.toFixed(1);
      const escR = escapeXml(cleanRating);
      parts.push(`<text x="${rx}" y="${META_Y + 1.5}" ${fontAttrs} fill="${metaShadow}">${escR}</text>`);
      parts.push(`<text x="${rx}" y="${META_Y}" ${fontAttrs} fill="${metaFill}">${escR}</text>`);
    }
  }

  return Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${parts.join('')}</svg>`);
}

async function fetchImageBuffer(url, label) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'ah-poster-worker/2.0' },
  });
  if (!res.ok) {
    throw Object.assign(new Error(`${label} returned ${res.status}`), { status: 502 });
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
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
  const fallbackTitle = (url.searchParams.get('title') || '').trim();
  const pillBgParam = (url.searchParams.get('pillBg') || '').trim();

  const useBackdrop = backdropParam && TMDB_PATH_RE.test(backdropParam);
  const usePoster = pathParam && TMDB_PATH_RE.test(pathParam);

  if (!useBackdrop && !usePoster) {
    return sendJson(res, 400, { error: 'Valid TMDB path or backdrop parameter required (e.g. /abc.jpg)' });
  }

  const baseUrl = useBackdrop
    ? `https://image.tmdb.org/t/p/w780${backdropParam}`
    : `https://image.tmdb.org/t/p/w500${pathParam}`;
  const validLogoUrl = logoParam && TMDB_PATH_RE.test(logoParam)
    ? `https://image.tmdb.org/t/p/w500${logoParam}`
    : null;

  await acquireSlot();
  try {
    // Download base image and optional PNG logo in parallel (no extra TMDB API round-trips)
    const [baseRaw, logoRaw] = await Promise.all([
      fetchImageBuffer(baseUrl, 'TMDB base'),
      validLogoUrl
        ? fetchImageBuffer(validLogoUrl, 'TMDB logo').catch(() => null)
        : Promise.resolve(null),
    ]);

    const hexMatch = pillBgParam.match(HEX_RE);
    const pillColor = badge
      ? (hexMatch ? `#${hexMatch[1]}` : await extractAdaptivePillColor(baseRaw))
      : '#F4C97A';

    const layers = [{ input: buildGradientSvg(), top: 0, left: 0 }];
    let hasLogo = false;

    if (logoRaw) {
      const { data: logoPng, info: logoInfo } = await sharp(logoRaw)
        .resize(LOGO_MAX_W, LOGO_MAX_H, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer({ resolveWithObject: true });

      const metaTop = META_Y - META_FONT_SIZE * INTER_CAP_RATIO;
      const logoBottom = Math.round(metaTop - LOGO_GAP);
      const logoTop = Math.max(PILL_H + 18, logoBottom - logoInfo.height);
      const logoLeft = Math.round((W - logoInfo.width) / 2);

      layers.push({ input: logoPng, top: logoTop, left: logoLeft });
      hasLogo = true;
    }

    const uiSvg = buildUiSvg({
      badge,
      pillColor,
      genre,
      rating,
      fallbackTitle: useBackdrop ? fallbackTitle : '',
      hasLogo,
    });
    layers.push({ input: uiSvg, top: 0, left: 0 });

    const out = await sharp(baseRaw)
      .resize(W, H, { fit: 'cover', position: 'centre' })
      .composite(layers)
      .webp({ quality: 82, effort: 2 })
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
