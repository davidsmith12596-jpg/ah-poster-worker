const http = require("http");
const sharp = require("sharp");

sharp.cache(false);

const PORT = process.env.PORT || 3000;
const TEST_IMG =
  "https://image.tmdb.org/t/p/w500/q6y0Go1tsGEsmtFryDOJo3dEmqu.jpg";

const server = http.createServer(async (req, res) => {
  if (req.url === "/health") {
    try {
      const r = await fetch(TEST_IMG, {
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            outboundWorks: true,
            tmdbStatus: r.status,
            note: "TMDB reachable, try another poster URL",
          })
        );
      }
      const buf = Buffer.from(await r.arrayBuffer());
      const webp = await sharp(buf).webp({ quality: 80 }).toBuffer();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          outboundWorks: true,
          sharpWorks: true,
          tmdbStatus: r.status,
          webpBytes: webp.length,
        })
      );
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          outboundWorks: false,
          error: err.message,
        })
      );
    }
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Poster worker alive. Visit /health to test TMDB + sharp.");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Listening on port", PORT);
});
