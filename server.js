/* Pardhan jaat - BetaDrop-style IPA install server. No dependencies.
 *
 * BetaDrop method: the IPA and its OTA manifest.plist are served from a
 * public HTTPS address, and the install link is
 *   itms-services://?action=download-manifest&url=<https manifest url>
 * Safari/iOS fetches the manifest, then downloads the IPA from the URL
 * inside it. That is why public HTTPS hosting is required: iOS will not
 * accept a manifest or IPA from a private/in-app address.
 *
 * Run:  node server.js
 * Env:  PORT            (default 3000)
 *       PUBLIC_BASE_URL (e.g. https://install.example.com) - recommended
 *       TLS_KEY, TLS_CERT - paths to PEM files; if set, serves HTTPS itself.
 *                           Otherwise serves HTTP; put it behind an HTTPS
 *                           reverse proxy (nginx/Caddy/Cloudflare/Render...).
 *       MAX_UPLOAD_MB   (default 3072)
 */
"use strict";

var http = require("http");
var https = require("https");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var url = require("url");
var qr = require("./qr.js");

var PORT = parseInt(process.env.PORT || "3000", 10);
// Default 600 MB: badi IPA (jaise ~390 MB) bhi aa jaye. Chunked upload se
// memory par bojh nahi padta, file disk par tukdo mein judti hai.
var MAX_BYTES = parseInt(process.env.MAX_UPLOAD_MB || "3072", 10) * 1024 * 1024;
var CHUNK_BYTES = 5 * 1024 * 1024; // client 5 MB ke tukde bhejta hai
var ROOT = __dirname;
var UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, "uploads");
try {
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.accessSync(UPLOAD_DIR, fs.constants.W_OK);
} catch (e) {
  UPLOAD_DIR = path.join(require("os").tmpdir(), "pardhan-jaat-uploads");
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

function safeDecode(s) {
  try { return decodeURIComponent(String(s || "")); } catch (e) { return ""; }
}
function cleanText(s, max) {
  return String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f]/g, "")
    .trim().slice(0, max || 100);
}
function cleanBundleId(s) {
  s = cleanText(s, 100);
  return /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(s) ? s : "com.example.app";
}
function cleanVersion(s) {
  s = cleanText(s, 20);
  return /^[0-9][0-9A-Za-z.-]*$/.test(s) ? s : "1.0";
}
function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.mzstatic.com; " +
    "connect-src 'self'; object-src 'none'; base-uri 'none'; " +
    "frame-ancestors 'none'; form-action 'self'");
}
function escXml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function escHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function baseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  }
  var proto = req.headers["x-forwarded-proto"] || (req.socket.encrypted ? "https" : "http");
  proto = String(proto).split(",")[0].trim().toLowerCase();
  if (proto !== "http" && proto !== "https") proto = "https";
  var host = String(req.headers["x-forwarded-host"] || req.headers.host || ("localhost:" + PORT))
    .split(",")[0].trim();
  if (!/^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(host)) host = "localhost:" + PORT;
  return proto + "://" + host;
}

function manifestPlist(ipaUrl, bundleId, title, version) {
  bundleId = cleanBundleId(bundleId);
  title = cleanText(title, 100) || "App";
  version = cleanVersion(version);
  ipaUrl = cleanText(ipaUrl, 2048);
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
    '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n<dict>\n  <key>items</key>\n  <array>\n    <dict>\n' +
    '      <key>assets</key>\n      <array>\n        <dict>\n' +
    '          <key>kind</key>\n          <string>software-package</string>\n' +
    '          <key>url</key>\n          <string>' + escXml(ipaUrl) + '</string>\n' +
    '        </dict>\n      </array>\n' +
    '      <key>metadata</key>\n      <dict>\n' +
    '        <key>bundle-identifier</key>\n        <string>' + escXml(bundleId) + '</string>\n' +
    '        <key>bundle-version</key>\n        <string>' + escXml(version) + '</string>\n' +
    '        <key>kind</key>\n        <string>software</string>\n' +
    '        <key>title</key>\n        <string>' + escXml(title) + '</string>\n' +
    '      </dict>\n    </dict>\n  </array>\n</dict>\n</plist>\n';
}

function installUrl(manifestUrl) {
  return "itms-services://?action=download-manifest&url=" + encodeURIComponent(manifestUrl);
}

function validId(id) { return /^[a-z0-9]{8,32}$/.test(id || ""); }
function metaPath(id) {
  if (!validId(id)) throw new Error("bad id");
  return path.join(UPLOAD_DIR, id + ".json");
}
function ipaPath(id) {
  if (!validId(id)) throw new Error("bad id");
  return path.join(UPLOAD_DIR, id + ".ipa");
}
function readMeta(id) {
  if (!validId(id)) return null;
  try { return JSON.parse(fs.readFileSync(metaPath(id), "utf8")); }
  catch (e) { return null; }
}

function send(res, code, type, body) {
  if (res.headersSent) return;
  securityHeaders(res);
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}
function sendJson(res, code, obj) {
  send(res, code, "application/json; charset=utf-8", JSON.stringify(obj));
}

/* ---- Chunked upload (badi file, kam memory) ----
 * POST /upload/start   headers: X-File-Name, X-Title, X-Bundle-Id,
 *                      X-Version, X-File-Size  -> { id, chunkSize, totalChunks }
 * POST /upload/chunk?id=<id>&index=<n>  raw chunk body (<=5 MB, retry safe:
 *                      wahi index dobara bhejne se purana tukda badal jata hai)
 * POST /upload/finish?id=<id>  tukde jod ke .ipa banata hai, wahi jawab
 *                      jo purana /upload deta tha.
 * Tukde UPLOAD_DIR/.partial/<id>/ mein rehte hain, 24 ghante se purane
 * adhoore upload apne aap saaf ho jate hain. */
function partialDir(id) {
  if (!validId(id)) throw new Error("bad id");
  return path.join(UPLOAD_DIR, ".partial", id);
}
function partMetaPath(id) {
  if (!validId(id)) throw new Error("bad id");
  return path.join(UPLOAD_DIR, ".partial", id + ".part.json");
}
function readPartMeta(id) {
  if (!validId(id)) return null;
  try { return JSON.parse(fs.readFileSync(partMetaPath(id), "utf8")); }
  catch (e) { return null; }
}
function rmDir(dir) {
  try {
    var names = fs.readdirSync(dir);
    for (var i = 0; i < names.length; i++) {
      try { fs.unlinkSync(path.join(dir, names[i])); } catch (e) {}
    }
    fs.rmdirSync(dir);
  } catch (e) {}
}
function cleanupStalePartials() {
  var base = path.join(UPLOAD_DIR, ".partial");
  var names = [];
  try { names = fs.readdirSync(base); } catch (e) { return; }
  var cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (var i = 0; i < names.length; i++) {
    var p = path.join(base, names[i]);
    try {
      var st = fs.statSync(p);
      if (st.mtimeMs < cutoff) {
        if (st.isDirectory()) rmDir(p); else fs.unlinkSync(p);
      }
    } catch (e) {}
  }
}
function uploadMetaFromHeaders(req) {
  var fileName = cleanText(path.basename(safeDecode(req.headers["x-file-name"] || "app.ipa")), 120);
  if (!/\.ipa(?:\s+\d+)?$/i.test(fileName)) return null;
  fileName = fileName.replace(/\.ipa(?:\s+\d+)?$/i, ".ipa");
  return {
    fileName: fileName,
    title: cleanText(safeDecode(req.headers["x-title"] || ""), 100) ||
      fileName.replace(/\.ipa$/i, ""),
    bundleId: cleanBundleId(safeDecode(req.headers["x-bundle-id"] || "")),
    version: cleanVersion(safeDecode(req.headers["x-version"] || ""))
  };
}
function finishUploadResponse(req, res, id, meta, sizeBytes) {
  var full = {
    id: id, fileName: meta.fileName, title: meta.title,
    bundleId: meta.bundleId, version: meta.version,
    sizeBytes: sizeBytes, createdAt: new Date().toISOString()
  };
  fs.writeFileSync(metaPath(id), JSON.stringify(full, null, 2));
  var base = baseUrl(req);
  var manifestUrl = base + "/m/" + id + ".plist";
  sendJson(res, 200, {
    id: id, fileName: meta.fileName, title: meta.title,
    sizeBytes: sizeBytes,
    ipaUrl: base + "/files/" + id + ".ipa",
    manifestUrl: manifestUrl,
    installUrl: installUrl(manifestUrl),
    installPageUrl: base + "/i/" + id,
    isHttps: base.indexOf("https://") === 0
  });
}
function handleUploadStart(req, res) {
  var meta = uploadMetaFromHeaders(req);
  if (!meta) return sendJson(res, 400, { error: "Sirf .ipa file upload karo." });
  var size = parseInt(req.headers["x-file-size"] || "0", 10);
  if (!size || size < 1) return sendJson(res, 400, { error: "File khaali hai." });
  if (size > MAX_BYTES) {
    return sendJson(res, 413, { error: "File bahut badi hai (max " +
      Math.round(MAX_BYTES / 1048576) + " MB)." });
  }
  cleanupStalePartials();
  var id = crypto.randomBytes(6).toString("hex");
  meta.sizeBytes = size;
  meta.totalChunks = Math.ceil(size / CHUNK_BYTES);
  meta.chunkSize = CHUNK_BYTES;
  try {
    fs.mkdirSync(partialDir(id), { recursive: true });
    fs.writeFileSync(partMetaPath(id), JSON.stringify(meta));
  } catch (e) {
    return sendJson(res, 500, { error: "Upload shuru nahi hua." });
  }
  req.resume();
  sendJson(res, 200, { id: id, chunkSize: CHUNK_BYTES, totalChunks: meta.totalChunks });
}
function handleUploadChunk(req, res, query) {
  var id = String(query.id || "");
  var index = parseInt(query.index, 10);
  var meta = readPartMeta(id);
  if (!meta) return sendJson(res, 404, { error: "Upload nahi mila. Dobara shuru karo." });
  if (isNaN(index) || index < 0 || index >= meta.totalChunks) {
    return sendJson(res, 400, { error: "Galat tukda number." });
  }
  var expected = index === meta.totalChunks - 1
    ? meta.sizeBytes - CHUNK_BYTES * (meta.totalChunks - 1)
    : CHUNK_BYTES;
  var declared = parseInt(req.headers["content-length"] || "0", 10);
  if (declared > CHUNK_BYTES) {
    return sendJson(res, 413, { error: "Tukda bahut bada hai." });
  }
  var dest = path.join(partialDir(id), index + ".part");
  var tmp = dest + ".tmp";
  var out = fs.createWriteStream(tmp);
  var received = 0, failed = false;
  req.on("data", function (c) {
    received += c.length;
    if (received > CHUNK_BYTES && !failed) {
      failed = true; out.destroy();
      fs.unlink(tmp, function () {});
      sendJson(res, 413, { error: "Tukda bahut bada hai." });
      req.destroy();
    }
  });
  req.pipe(out);
  out.on("error", function () {
    if (!failed) { failed = true; sendJson(res, 500, { error: "Tukda save nahi hua." }); }
  });
  req.on("error", function () {
    if (!failed) { failed = true; out.destroy(); fs.unlink(tmp, function () {}); }
  });
  out.on("finish", function () {
    if (failed) return;
    if (received !== expected) {
      fs.unlink(tmp, function () {});
      return sendJson(res, 400, { error: "Tukda adhoora aaya, dobara bhejo." });
    }
    try { fs.renameSync(tmp, dest); }
    catch (e) { return sendJson(res, 500, { error: "Tukda save nahi hua." }); }
    sendJson(res, 200, { ok: true, index: index });
  });
}
function handleUploadFinish(req, res, query) {
  var id = String(query.id || "");
  var meta = readPartMeta(id);
  if (!meta) return sendJson(res, 404, { error: "Upload nahi mila. Dobara shuru karo." });
  req.resume();
  var dir = partialDir(id);
  for (var i = 0; i < meta.totalChunks; i++) {
    if (!fs.existsSync(path.join(dir, i + ".part"))) {
      return sendJson(res, 400, { error: "Upload adhoora hai, tukda " + (i + 1) + " nahi aaya." });
    }
  }
  var dest = ipaPath(id);
  var out = fs.createWriteStream(dest);
  var idx = 0, total = 0, failed = false;
  function fail(msg) {
    if (failed) return; failed = true;
    out.destroy();
    fs.unlink(dest, function () {});
    sendJson(res, 500, { error: msg });
  }
  out.on("error", function () { fail("File jod nahi payi."); });
  function next() {
    if (failed) return;
    if (idx >= meta.totalChunks) {
      out.end(function () {
        if (failed) return;
        if (total !== meta.sizeBytes) return fail("File ka size match nahi hua.");
        rmDir(dir);
        try { fs.unlinkSync(partMetaPath(id)); } catch (e) {}
        finishUploadResponse(req, res, id, meta, total);
      });
      return;
    }
    var rs = fs.createReadStream(path.join(dir, idx + ".part"));
    rs.on("data", function (c) { total += c.length; });
    rs.on("error", function () { fail("File jod nahi payi."); });
    rs.on("end", function () { idx++; next(); });
    rs.pipe(out, { end: false });
  }
  next();
}

function handleUpload(req, res) {
  var declared = parseInt(req.headers["content-length"] || "0", 10);
  if (declared > MAX_BYTES) {
    return sendJson(res, 413, { error: "File bahut badi hai (max " +
      Math.round(MAX_BYTES / 1048576) + " MB)." });
  }
  var fileName = cleanText(path.basename(safeDecode(req.headers["x-file-name"] || "app.ipa")), 120);
  if (!/\.ipa(?:\s+\d+)?$/i.test(fileName)) {
    return sendJson(res, 400, { error: "Sirf .ipa file upload karo." });
  }
  // iOS duplicate suffix ("YoYo 2.0.1.ipa 3") -> store as "...ipa"
  fileName = fileName.replace(/\.ipa(?:\s+\d+)?$/i, ".ipa");
  var title = cleanText(safeDecode(req.headers["x-title"] || ""), 100) ||
    fileName.replace(/\.ipa$/i, "");
  var bundleId = cleanBundleId(safeDecode(req.headers["x-bundle-id"] || ""));
  var version = cleanVersion(safeDecode(req.headers["x-version"] || ""));

  var id = crypto.randomBytes(6).toString("hex"); // 12 hex chars, short link
  var dest = ipaPath(id);
  var out = fs.createWriteStream(dest);
  var received = 0;
  var failed = false;

  req.on("data", function (chunk) {
    received += chunk.length;
    if (received > MAX_BYTES && !failed) {
      failed = true;
      out.destroy();
      fs.unlink(dest, function () {});
      sendJson(res, 413, { error: "File bahut badi hai (max " +
        Math.round(MAX_BYTES / 1048576) + " MB)." });
      req.destroy();
    }
  });
  req.pipe(out);
  out.on("error", function () {
    if (!failed) { failed = true; sendJson(res, 500, { error: "Upload save nahi hua." }); }
  });
  out.on("finish", function () {
    if (failed) return;
    if (received === 0) {
      fs.unlink(dest, function () {});
      return sendJson(res, 400, { error: "File khaali hai." });
    }
    var meta = {
      id: id, fileName: fileName, title: title, bundleId: bundleId,
      version: version, sizeBytes: received, createdAt: new Date().toISOString()
    };
    fs.writeFileSync(metaPath(id), JSON.stringify(meta, null, 2));
    var base = baseUrl(req);
    var manifestUrl = base + "/m/" + id + ".plist";
    sendJson(res, 200, {
      id: id,
      fileName: fileName,
      title: title,
      sizeBytes: received,
      ipaUrl: base + "/files/" + id + ".ipa",
      manifestUrl: manifestUrl,
      installUrl: installUrl(manifestUrl),
      installPageUrl: base + "/i/" + id,
      isHttps: base.indexOf("https://") === 0
    });
  });
}

function handleSearch(req, res, query) {
  var q = cleanText(query.q || "", 80);
  if (!q) return sendJson(res, 400, { error: "App ka naam likho." });
  var pathQ = "/search?term=" + encodeURIComponent(q) +
    "&entity=software&country=IN&limit=10";
  var done = false;
  function fail() {
    if (!done) { done = true; sendJson(res, 502, { error: "Search nahi hua. Dobara try karo." }); }
  }
  var up;
  try {
    up = https.get({
      hostname: "itunes.apple.com", path: pathQ, method: "GET",
      headers: { "Accept": "application/json", "User-Agent": "PardhanJaat/1.0" }
    }, function (r) {
      var chunks = [], total = 0;
      r.on("data", function (c) {
        total += c.length;
        if (total > 1024 * 1024) { r.destroy(); fail(); return; }
        chunks.push(c);
      });
      r.on("end", function () {
        if (done) return;
        var data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) {}
        if (!data || !data.results) return fail();
        var out = [];
        for (var i = 0; i < data.results.length && out.length < 10; i++) {
          var a = data.results[i];
          if (!a || !a.bundleId) continue;
          var art = cleanText(a.artworkUrl100 || "", 500);
          if (!/^https:\/\//i.test(art)) art = "";
          out.push({
            trackName: cleanText(a.trackName || "", 120),
            bundleId: cleanBundleId(a.bundleId),
            version: cleanVersion(a.version || ""),
            artworkUrl100: art,
            minimumOsVersion: cleanText(a.minimumOsVersion || "", 20)
          });
        }
        done = true;
        sendJson(res, 200, { results: out });
      });
      r.on("error", fail);
    });
  } catch (e) { return fail(); }
  up.setTimeout(8000, function () { up.destroy(); fail(); });
  up.on("error", fail);
}

function handleApps(req, res, query) {
  var q = cleanText(query.q || "", 80).toLowerCase();
  var base = baseUrl(req);
  var out = [];
  var names = [];
  try { names = fs.readdirSync(UPLOAD_DIR); } catch (e) { names = []; }
  for (var i = 0; i < names.length; i++) {
    var m = names[i].match(/^([a-z0-9]{8,32})\.json$/);
    if (!m) continue;
    var id = m[1];
    var meta = readMeta(id);
    if (!meta || !fs.existsSync(ipaPath(id))) continue;
    var title = cleanText(meta.title || "", 100);
    var bundleId = cleanBundleId(meta.bundleId || "");
    var version = cleanVersion(meta.version || "");
    var fileName = cleanText(path.basename(String(meta.fileName || "")), 120);
    var hay = (title + " " + bundleId + " " + version + " " + fileName).toLowerCase();
    if (q && hay.indexOf(q) === -1) continue;
    var manifestUrl = base + "/m/" + id + ".plist";
    out.push({
      id: id, title: title, bundleId: bundleId, version: version,
      fileName: fileName,
      createdAt: cleanText(meta.createdAt || "", 40),
      installPageUrl: base + "/i/" + id,
      installUrl: installUrl(manifestUrl)
    });
  }
  out.sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; });
  sendJson(res, 200, { results: out.slice(0, 50) });
}

function installPage(req, res, id) {
  var meta = readMeta(id);
  if (!meta || !fs.existsSync(ipaPath(id))) {
    return send(res, 404, "text/plain; charset=utf-8", "Not found");
  }
  var base = baseUrl(req);
  var manifestUrl = base + "/m/" + id + ".plist";
  var link = installUrl(manifestUrl);
  var code = qr.encodeText(link);
  var qrSvg = code ? qr.toSvg(code, 6, 4) : "<p>QR ke liye link bahut lamba hai.</p>";
  var httpsWarn = base.indexOf("https://") === 0 ? "" :
    '<p class="warn">Ye page abhi HTTPS par nahi hai. iPhone install ke liye ' +
    'public HTTPS address zaroori hai, warna Safari link nahi kholega.</p>';
  var html = '<!DOCTYPE html><html lang="hi"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Pardhan jaat</title><style>' +
    'body{font-family:-apple-system,Helvetica,Arial,sans-serif;background:#111;color:#fff;' +
    'text-align:center;padding:24px;margin:0}' +
    'h1{font-size:28px;margin:8px 0}.name{font-size:18px;word-break:break-all}' +
    'a.btn{display:block;max-width:340px;margin:20px auto;padding:16px;background:#0a84ff;' +
    'color:#fff;font-size:20px;font-weight:bold;text-decoration:none;border-radius:14px}' +
    '.warn{color:#ffb340;max-width:420px;margin:16px auto}' +
    '.small{color:#aaa;font-size:14px;max-width:420px;margin:12px auto}' +
    'svg{max-width:80vw;height:auto;background:#fff;border-radius:8px}</style></head><body>' +
    '<h1>Pardhan jaat</h1>' +
    '<p class="name">' + escHtml(meta.fileName) + '</p>' +
    httpsWarn +
    '<a class="btn" href="' + escHtml(link) + '">Direct Install</a>' +
    qrSvg +
    '<p class="small">Install tabhi hoga jab ye IPA is iPhone ke liye signed ho. ' +
    'App jis iOS version se neeche bani hi nahi hai, us par nahi chalegi.</p>' +
    '</body></html>';
  send(res, 200, "text/html; charset=utf-8", html);
}

function handler(req, res) {
  try { route(req, res); }
  catch (e) {
    // Kabhi stack trace client ko mat bhejo.
    if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", "Server error");
    else res.end();
  }
}
function route(req, res) {
  var parsed = url.parse(req.url, true);
  var pathname = parsed.pathname || "/";

  if (req.method === "POST" && pathname === "/upload") return handleUpload(req, res);
  if (req.method === "POST" && pathname === "/upload/start") return handleUploadStart(req, res);
  if (req.method === "POST" && pathname === "/upload/chunk") return handleUploadChunk(req, res, parsed.query);
  if (req.method === "POST" && pathname === "/upload/finish") return handleUploadFinish(req, res, parsed.query);

  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
  }

  if (pathname === "/search") return handleSearch(req, res, parsed.query);
  if (pathname === "/apps") return handleApps(req, res, parsed.query);

  if (pathname === "/" || pathname === "/index.html") {
    return fs.readFile(path.join(ROOT, "index.html"), function (err, data) {
      if (err) return send(res, 500, "text/plain", "index.html missing");
      send(res, 200, "text/html; charset=utf-8", data);
    });
  }
  if (pathname === "/qr.js") {
    return fs.readFile(path.join(ROOT, "qr.js"), function (err, data) {
      if (err) return send(res, 500, "text/plain", "qr.js missing");
      send(res, 200, "application/javascript; charset=utf-8", data);
    });
  }
  if (pathname === "/photo.jpg") {
    return fs.readFile(path.join(ROOT, "photo.jpg"), function (err, data) {
      if (err) return send(res, 404, "text/plain", "Not found");
      securityHeaders(res);
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Content-Length": data.length,
        "Cache-Control": "public, max-age=86400"
      });
      if (req.method === "HEAD") return res.end();
      res.end(data);
    });
  }

  var m;
  if ((m = pathname.match(/^\/files\/([a-z0-9]{8,32})\.ipa$/))) {
    var file = ipaPath(m[1]);
    if (!fs.existsSync(file)) return send(res, 404, "text/plain", "Not found");
    var stat = fs.statSync(file);
    securityHeaders(res);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment; filename=\"app.ipa\"",
      "Content-Length": stat.size,
      "Cache-Control": "no-store"
    });
    if (req.method === "HEAD") return res.end();
    return fs.createReadStream(file).pipe(res);
  }

  if ((m = pathname.match(/^\/m\/([a-z0-9]{8,32})\.plist$/))) {
    var meta = readMeta(m[1]);
    if (!meta) return send(res, 404, "text/plain", "Not found");
    var ipaUrl = baseUrl(req) + "/files/" + m[1] + ".ipa";
    return send(res, 200, "application/xml; charset=utf-8",
      manifestPlist(ipaUrl, meta.bundleId, meta.title, meta.version));
  }

  if (pathname === "/manifest.plist") {
    var q = parsed.query;
    var ipaParam = cleanText(q.ipa || "", 2048);
    if (!/^https:\/\/[^\s<>"']+$/i.test(ipaParam)) {
      return send(res, 400, "text/plain", "Sahi HTTPS .ipa link chahiye");
    }
    return send(res, 200, "application/xml; charset=utf-8",
      manifestPlist(ipaParam, q.bundle, q.title, q.version));
  }

  if ((m = pathname.match(/^\/i\/([a-z0-9]{8,32})$/))) {
    return installPage(req, res, m[1]);
  }

  if ((m = pathname.match(/^\/api\/([a-z0-9]{8,32})$/))) {
    var meta2 = readMeta(m[1]);
    if (!meta2) return sendJson(res, 404, { error: "Not found" });
    var base = baseUrl(req);
    var manifestUrl = base + "/m/" + m[1] + ".plist";
    meta2.ipaUrl = base + "/files/" + m[1] + ".ipa";
    meta2.manifestUrl = manifestUrl;
    meta2.installUrl = installUrl(manifestUrl);
    meta2.installPageUrl = base + "/i/" + m[1];
    return sendJson(res, 200, meta2);
  }

  send(res, 404, "text/plain; charset=utf-8", "Not found");
}

var server;
if (process.env.TLS_KEY && process.env.TLS_CERT &&
    fs.existsSync(process.env.TLS_KEY) && fs.existsSync(process.env.TLS_CERT)) {
  server = https.createServer({
    key: fs.readFileSync(process.env.TLS_KEY),
    cert: fs.readFileSync(process.env.TLS_CERT)
  }, handler);
} else {
  server = http.createServer(handler);
}
server.headersTimeout = 60000;
server.requestTimeout = 15 * 60 * 1000; // badi IPA slow net par bhi aa jaye
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
server.on("clientError", function (err, socket) {
  try { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); } catch (e) {}
});
server.listen(PORT, function () {
  console.log("Pardhan jaat chal raha hai: port " + PORT +
    (process.env.TLS_KEY ? " (HTTPS)" : " (HTTP - public use ke liye HTTPS proxy lagao)"));
});
