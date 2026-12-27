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
 *       MAX_UPLOAD_MB   (default 300)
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
var MAX_BYTES = parseInt(process.env.MAX_UPLOAD_MB || "300", 10) * 1024 * 1024;
var ROOT = __dirname;
var UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, "uploads");
try {
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.accessSync(UPLOAD_DIR, fs.constants.W_OK);
} catch (e) {
  UPLOAD_DIR = path.join(require("os").tmpdir(), "pardhan-jaat-uploads");
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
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
  proto = String(proto).split(",")[0].trim();
  var host = req.headers["x-forwarded-host"] || req.headers.host || ("localhost:" + PORT);
  return proto + "://" + host;
}

function manifestPlist(ipaUrl, bundleId, title, version) {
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

function metaPath(id) { return path.join(UPLOAD_DIR, id + ".json"); }
function ipaPath(id) { return path.join(UPLOAD_DIR, id + ".ipa"); }
function readMeta(id) {
  try { return JSON.parse(fs.readFileSync(metaPath(id), "utf8")); }
  catch (e) { return null; }
}
function validId(id) { return /^[a-z0-9]{8,32}$/.test(id || ""); }

function send(res, code, type, body) {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}
function sendJson(res, code, obj) {
  send(res, code, "application/json; charset=utf-8", JSON.stringify(obj));
}

function handleUpload(req, res) {
  var fileName = decodeURIComponent(req.headers["x-file-name"] || "app.ipa");
  if (!/\.ipa$/i.test(fileName)) {
    return sendJson(res, 400, { error: "Sirf .ipa file upload karo." });
  }
  var title = decodeURIComponent(req.headers["x-title"] || "") ||
    fileName.replace(/\.ipa$/i, "");
  var bundleId = decodeURIComponent(req.headers["x-bundle-id"] || "") || "com.example.app";
  var version = decodeURIComponent(req.headers["x-version"] || "") || "1.0";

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
  var parsed = url.parse(req.url, true);
  var pathname = parsed.pathname || "/";

  if (req.method === "POST" && pathname === "/upload") return handleUpload(req, res);

  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
  }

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

  var m;
  if ((m = pathname.match(/^\/files\/([a-z0-9]{8,32})\.ipa$/))) {
    var file = ipaPath(m[1]);
    if (!fs.existsSync(file)) return send(res, 404, "text/plain", "Not found");
    var stat = fs.statSync(file);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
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
    if (!q.ipa) return send(res, 400, "text/plain", "ipa parameter chahiye");
    return send(res, 200, "application/xml; charset=utf-8",
      manifestPlist(q.ipa, q.bundle || "com.example.app",
                    q.title || "App", q.version || "1.0"));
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
server.listen(PORT, function () {
  console.log("Pardhan jaat chal raha hai: port " + PORT +
    (process.env.TLS_KEY ? " (HTTPS)" : " (HTTP - public use ke liye HTTPS proxy lagao)"));
});
