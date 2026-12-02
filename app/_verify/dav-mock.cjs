/**
 * 最小 WebDAV 假服务器，只为端到端验证用（不依赖真实网盘账号）。
 *
 * 支持 OPTIONS / PROPFIND(0,1) / MKCOL / PUT / GET / DELETE，Basic 认证。
 * 故意让命名空间混搭（`D:` + `lp1:`、大写前缀），用来验证客户端的 XML 解析
 * 不依赖前缀写法——真服务器各家都不一样。
 *
 * 用法：node dav-mock.cjs [port]
 */
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "_dav-root");
const USER = "tiku";
const PASS = "app-pass-123";
const PORT = Number(process.argv[2] || 8730);

fs.mkdirSync(ROOT, { recursive: true });

function authOk(req) {
  const h = req.headers["authorization"] || "";
  if (!h.toLowerCase().startsWith("basic ")) return false;
  const raw = Buffer.from(h.slice(6), "base64").toString("utf8");
  return raw === `${USER}:${PASS}`;
}

function toFs(urlPath) {
  const clean = decodeURIComponent(urlPath.split("?")[0]);
  return path.join(ROOT, clean);
}

function multistatus(urlPath, depth) {
  const target = toFs(urlPath);
  if (!fs.existsSync(target)) return null;
  const base = urlPath.endsWith("/") ? urlPath : urlPath + "/";
  const entries = [{ href: base, dir: true, size: 0, mtime: new Date().toUTCString() }];
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    return null; // 文件上的 PROPFIND 这里用不到
  }
  if (depth !== "0") {
    for (const name of fs.readdirSync(target)) {
      const s = fs.statSync(path.join(target, name));
      entries.push({
        href: base + encodeURIComponent(name) + (s.isDirectory() ? "/" : ""),
        dir: s.isDirectory(),
        size: s.size,
        mtime: s.mtime.toUTCString(),
      });
    }
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:lp1="DAV:">
${entries
  .map(
    (e) => `  <D:response>
    <D:href>${e.href}</D:href>
    <D:propstat>
      <D:prop>
        <lp1:resourcetype>${e.dir ? "<D:collection/>" : ""}</lp1:resourcetype>
        ${e.dir ? "" : `<lp1:getcontentlength>${e.size}</lp1:getcontentlength>`}
        <lp1:getlastmodified>${e.mtime}</lp1:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`,
  )
  .join("\n")}
</D:multistatus>`;
}

const server = http.createServer((req, res) => {
  if (!authOk(req)) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="dav"' });
    return res.end("auth required");
  }
  const urlPath = req.url.split("?")[0];
  const target = toFs(urlPath);

  if (req.method === "OPTIONS") {
    res.writeHead(200, {
      DAV: "1,2",
      Allow: "OPTIONS,PROPFIND,MKCOL,PUT,GET,DELETE",
    });
    return res.end();
  }

  if (req.method === "PROPFIND") {
    const body = multistatus(urlPath, String(req.headers["depth"] ?? "1"));
    if (body === null) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("not found");
    }
    res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
    return res.end(body);
  }

  if (req.method === "MKCOL") {
    if (fs.existsSync(target)) {
      res.writeHead(405);
      return res.end();
    }
    fs.mkdirSync(target, { recursive: true });
    res.writeHead(201);
    return res.end();
  }

  if (req.method === "PUT") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.concat(chunks));
      res.writeHead(201);
      res.end();
    });
    return;
  }

  if (req.method === "GET") {
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    return res.end(fs.readFileSync(target));
  }

  res.writeHead(405);
  res.end();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`dav-mock 就绪 http://127.0.0.1:${PORT}/  (root=${ROOT})`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
