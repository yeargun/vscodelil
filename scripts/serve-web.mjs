// Static HTTP server for Code - LilScript Web Workbench (out/web/).
// Supports brotli/gzip content-encoding negotiation, modern MIME types, COOP/CORS headers,
// and clean SIGINT/SIGTERM shutdown. Also exports startWebServer() for automated tests.
//
// Usage:
//   node scripts/serve-web.mjs [--port 4173] [--dir out/web] [--host 127.0.0.1]
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".wasm", ".map", ".txt"]);

export async function startWebServer({ dir, port = 4173, host = "127.0.0.1" } = {}) {
  const rootDir = resolve(dir ?? join(dirname(new URL(import.meta.url).pathname), "..", "out/web"));
  const cache = new Map(); // path -> { mtimeMs, raw, br, gz }

  function loadAsset(filePath, ext) {
    const st = statSync(filePath);
    const cached = cache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return cached;
    }
    const raw = readFileSync(filePath);
    const entry = { mtimeMs: st.mtimeMs, raw, br: null, gz: null };
    if (COMPRESSIBLE.has(ext) && raw.length >= 256) {
      entry.br = brotliCompressSync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
      });
      entry.gz = gzipSync(raw, { level: 6 });
    }
    cache.set(filePath, entry);
    return entry;
  }

  const server = createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${host}`);
      let rel = decodeURIComponent(reqUrl.pathname);
      if (rel === "/" || rel === "") {
        rel = "/index.html";
      }
      const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, "");
      let filePath = resolve(rootDir, "." + (safeRel.startsWith("/") ? safeRel : "/" + safeRel));
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      if (existsSync(filePath) && statSync(filePath).isDirectory()) {
        filePath = join(filePath, "index.html");
      }
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }

      const ext = extname(filePath).toLowerCase();
      const contentType = MIME[ext] ?? "application/octet-stream";
      const asset = loadAsset(filePath, ext);
      const accept = String(req.headers["accept-encoding"] ?? "");

      const headers = {
        "Content-Type": contentType,
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "credentialless",
        "Vary": "Accept-Encoding",
        "Cache-Control": "no-cache",
      };

      let body = asset.raw;
      if (asset.br && accept.includes("br")) {
        body = asset.br;
        headers["Content-Encoding"] = "br";
      } else if (asset.gz && accept.includes("gzip")) {
        body = asset.gz;
        headers["Content-Encoding"] = "gzip";
      }
      headers["Content-Length"] = String(body.length);

      res.writeHead(200, headers);
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(body);
      }
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(String(err?.message ?? err));
    }
  });

  await new Promise((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(port, host, () => {
      server.removeListener("error", rejectStart);
      resolveStart();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  const close = () =>
    new Promise((resolveClose) => {
      server.close(() => resolveClose());
    });

  return { server, port: actualPort, host, url, dir: rootDir, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const flag = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const port = Number(flag("port", process.env.PORT ?? "4173"));
  const host = flag("host", "127.0.0.1");
  const dir = flag("dir", join(dirname(new URL(import.meta.url).pathname), "..", "out/web"));

  const srv = await startWebServer({ dir, port, host });
  console.log(`Serving ${srv.dir}`);
  console.log(`  Web Workbench: ${srv.url}/index.html`);
  console.log(`  Interop Demo:  ${srv.url}/interop-demo.html`);

  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
