const http = require("http");
const sharp = require("sharp");

sharp.cache(false);
sharp.concurrency(1);

const PORT = process.env.PORT || 3000;
const TMDB_BASE = "https://image.tmdb.org/t/p/w500";
const TEST_IMG = `${TMDB_BASE}/q6y0Go1tsGEsmtFryDOJo3dEmqu.jpg`;
const PATH_RE = /^\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/i;

// Simple concurrency queue to stay well under 0.5 GB RAM
const MAX_CONCURRENT = 3;
let activeJobs = 0;
const queue = [];

function runLimited(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeJobs++;
      fn()
        .then(resolve, reject)
        .finally(() => {
          activeJobs--;
          if (queue.length > 0) queue.shift()();
        });
    };
    if (activeJobs < MAX_CONCURRENT) start();
    else if (queue.length < 40) queue.push(start);
    else reject(new Error("Worker busy"));
  });
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getBadgeStyle(badge) {
  const b = badge.toLowerCase();
  if (b.includes("cinema")) return { bg: "#f59e0b", fg: "#111827" };
  if (b.includes("binge")) return { bg: "#10b981", fg: "#06281e" };
  if (b.includes("new")) return { bg: "#06b6d4", fg: "#082f49" };
  return { bg: "#6366f1", fg: "#ffffff" };
}

function buildOverlaySvg(w, h, { rating, source, badge, genre }) {
  const parts = [];
  const hasBottom = Boolean(rating || genre);

  if (hasBottom) {
    parts.push(`
      <defs>
        <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#000000" stop-opacity="0"/>
          <stop offset="55%" stop-color="#000000" stop-opacity="0.55"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0.92"/>
        </linearGradient>
      </defs>
      <rect x="0" y="${Math.round(h * 0.62)}" width="${w}" height="${Math.round(h * 0.38)}" fill="url(#fade)"/>
    `);
  }

  // Top-center vibrant pill badge (e.g., "In Cinema", "Binge Ready")
  if (badge) {
    const cleanBadge = escapeXml(badge.slice(0, 22).toUpperCase());
    const { bg, fg } = getBadgeStyle(badge);
    const pillW = Math.min(w - 40, Math.max(120, cleanBadge.length * 13 + 36));
    const pillH = 34;
    const pillX = Math.round((w - pillW) / 2);
    const pillY = 18;

    parts.push(`
      <rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="17" fill="${bg}" fill-opacity="0.95"/>
      <text x="${Math.round(w / 2)}" y="${pillY + 23}" text-anchor="middle"
        font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700"
        letter-spacing="1.2" fill="${fg}">${cleanBadge}</text>
    `);
  }

  // Bottom rating + faded genre line
  if (rating) {
    const cleanRating = escapeXml(rating.slice(0, 6));
    const cleanSource = escapeXml((source || "IMDb").slice(0, 10));
    const y = genre ? h - 46 : h - 22;

    parts.push(`
      <text x="22" y="${y}" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="700" fill="#fbbf24">★</text>
      <text x="48" y="${y}" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="700" fill="#ffffff">${cleanRating}</text>
      <text x="${48 + cleanRating.length * 15 + 10}" y="${y - 2}" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" font-weight="600" fill="#d1d5db" opacity="0.85">${cleanSource}</text>
    `);
  }

  if (genre) {
    const cleanGenre = escapeXml(genre.slice(0, 38));
    parts.push(`
      <text x="22" y="${h - 18}" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" font-weight="500"
        fill="#e5e7eb" opacity="0.78">${cleanGenre}</text>
    `);
  }

  return Buffer.from(`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">${parts.join("")}</svg>`);
}

async function renderPoster(params) {
  const path = params.get("path") || "";
  if (!PATH_RE.test(path)) {
    const err = new Error("Invalid TMDB poster path");
    err.status = 400;
    throw err;
  }

  const rating = params.get("rating") || "";
  const source = params.get("source") || "IMDb";
  const badge = params.get("badge") || "";
  const genre = params.get("genre") || "";
  const quality = Math.min(90, Math.max(50, parseInt(params.get("q") || "80", 10) || 80));

  const resp = await fetch(`${TMDB_BASE}${path}`, {
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    const err = new Error(`TMDB returned ${resp.status}`);
    err.status = 502;
    throw err;
  }

  const rawBuf = Buffer.from(await resp.arrayBuffer());
  const base = sharp(rawBuf);
  const meta = await base.metadata();
  const w = meta.width || 500;
  const h = meta.height || 750;

  const hasOverlay = Boolean(rating || badge || genre);
  const pipeline = hasOverlay
    ? base.composite([{ input: buildOverlaySvg(w, h, { rating, source, badge, genre }), top: 0, left: 0 }])
    : base;

  return pipeline.webp({ quality }).toBuffer();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/health") {
    try {
      const r = await fetch(TEST_IMG, { signal: AbortSignal.timeout(5000) });
      const buf = Buffer.from(await r.arrayBuffer());
      const webp = await sharp(buf).webp({ quality: 80 }).toBuffer();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ outboundWorks: true, sharpWorks: true, tmdbStatus: r.status, webpBytes: webp.length })
      );
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ outboundWorks: false, error: err.message }));
    }
  }

  if (url.pathname === "/poster") {
    try {
      const webp = await runLimited(() => renderPoster(url.searchParams));
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Cache-Control": "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end(webp);
    } catch (err) {
      const code = err.status || (err.message === "Worker busy" ? 503 : 500);
      res.writeHead(code, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Afternoon Heavy Poster Worker alive. Use /poster?path=/... or /health");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Listening on port", PORT);
});
