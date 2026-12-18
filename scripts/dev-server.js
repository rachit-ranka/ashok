// Local preview of the site with its /api functions, like Vercel serves them.
// Run: node scripts/dev-server.js [port]     (default port 8124), then open http://localhost:8124/rxtract/convert
// Settings: the same environment variables as on Vercel (GEMINI_API_KEY, GEMINI_MODEL, KV_REST_API_URL,
// KV_REST_API_TOKEN, USAGE_TOKEN, ...), either in the shell or as KEY=value lines in .env.local (git-ignored).
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
try {
  fs.readFileSync(path.join(root, '.env.local'), 'utf8').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  });
} catch (e) { /* no .env.local */ }
const port = +(process.argv[2] || process.env.PORT || 8124);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.csv': 'text/csv', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.includes('..')) { res.statusCode = 400; return res.end(); }
  let f = path.join(root, p);
  const tries = [f, f + '.html', path.join(f, 'index.html')];   // cleanUrls, like vercel.json
  f = tries.find(t => fs.existsSync(t) && fs.statSync(t).isFile());
  if (!f) { res.statusCode = 404; return res.end('Not found'); }
  res.setHeader('content-type', TYPES[path.extname(f)] || 'application/octet-stream');
  fs.createReadStream(f).pipe(res);
}

// vercel.json "redirects" (":path*" patterns), so old /aiocd links behave as on Vercel.
const REDIRECTS = (JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')).redirects || []).map(r => ({
  re: new RegExp('^' + r.source.replace(/\/:path\*$/, '(?:/(.*))?') + '$'), to: r.destination, code: r.permanent ? 308 : 307 }));

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  for (const r of REDIRECTS) {
    const hit = u.pathname.match(r.re);
    if (hit) { res.writeHead(r.code, { location: r.to.replace('/:path*', hit[1] ? '/' + hit[1] : '') + u.search }); return res.end(); }
  }
  const m = new URL(req.url, 'http://x').pathname.match(/^\/api\/([a-z0-9-]+)$/);
  if (!m) return serveStatic(req, res);
  const file = path.join(root, 'api', m[1] + '.js');
  if (!fs.existsSync(file)) { res.statusCode = 404; return res.end('No such function'); }
  try { await require(file)(req, res); }
  catch (e) { console.error(e); if (!res.headersSent) { res.statusCode = 500; res.end(String(e.message)); } }
}).listen(port, () => console.log('http://localhost:' + port + '/rxtract/convert'));
