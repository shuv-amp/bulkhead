#!/usr/bin/env node
// A local server for the site: the static files of cloud/ (so /site/ can
// import ../lib/*.mjs) and /api/* passed through to the demo service, as a
// static host's rewrite would do in production. Zero dependencies.
//
//   node cloud/site/serve.mjs [port] [service]
//   node cloud/site/serve.mjs 8080 http://127.0.0.1:21600    # the defaults
//
// then open http://localhost:8080/site/. Local use only: it binds 127.0.0.1.

import { createServer, request } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { resolve, extname, sep } from "node:path";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const port = Number(process.argv[2] ?? 8080);
const service = new URL(process.argv[3] ?? "http://127.0.0.1:21600");
const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

createServer((req, res) => {
  const url = new URL(req.url, "http://local");
  if (url.pathname.startsWith("/api/")) {
    const up = request({ host: service.hostname, port: service.port, method: req.method, path: url.pathname + url.search, headers: { ...req.headers, host: service.host } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `the demo service at ${service.host} is not answering (${e.code ?? e.message})` }));
    });
    req.pipe(up);
    res.on("close", () => up.destroy());
    return;
  }
  let path = resolve(ROOT, `.${decodeURIComponent(url.pathname)}`);
  if (path !== ROOT && !path.startsWith(ROOT + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (statSync(path).isDirectory()) {
      if (!url.pathname.endsWith("/")) {
        res.writeHead(301, { location: `${url.pathname}/${url.search}` }).end();
        return;
      }
      path = resolve(path, "index.html");
    }
    statSync(path);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(path).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}/site/  (api: ${service.origin})`));
