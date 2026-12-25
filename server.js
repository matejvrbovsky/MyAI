const http = require('http'), fs = require('fs'), path = require('path');
const { Readable } = require('stream');
const CFG_DIR = path.join(process.env.HOME, '.multiai');
const CFG = path.join(CFG_DIR, 'config.json');
const PROVIDERS = {
  groq: { name: 'Groq', base: 'https://api.groq.com/openai/v1' },
  gemini: { name: 'Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  nvidia: { name: 'NVIDIA NIM', base: 'https://integrate.api.nvidia.com/v1' },
  openrouter: { name: 'OpenRouter', base: 'https://openrouter.ai/api/v1' },
  cerebras: { name: 'Cerebras', base: 'https://api.cerebras.ai/v1' },
};
const loadCfg = () => { try { return JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch { return { keys: {} }; } };
const saveCfg = c => { fs.mkdirSync(CFG_DIR, { recursive: true }); fs.writeFileSync(CFG, JSON.stringify(c, null, 2), { mode: 0o600 }); };
const keysOf = () => loadCfg().keys || {};
const readBody = req => new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch { r({}); } }); });
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

const BAD = /(embed|rerank|tts|whisper|speech|audio|live|transcri|guard|safety|moderat|image|imagen|veo|video|flux|diffusion|retriev|ocr|parse|clip|translate|aqa|robot|computer-use|lyria|reward|bge|parakeet|canary|riva|trellis|sdxl|cosmos|nvclip|paligemma|deep-?research|banana|genie|antigravity|learnlm)/i;

let fresh = { t: 0, map: {} };
async function freshMap() {
  if (Date.now() - fresh.t < 6 * 3600 * 1000) return fresh.map;
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const map = {};
    for (const m of j.data || []) {
      const n = String(m.id).toLowerCase().split('/').pop().replace(/:.*$/, '');
      if (m.created && (!map[n] || m.created > map[n])) map[n] = m.created;
    }
    fresh = { t: Date.now(), map };
  } catch { fresh.t = Date.now() - 5 * 3600 * 1000; }
  return fresh.map;
}

const mcache = {};
async function listModels(pid, force) {
  const c = mcache[pid];
  if (!force && c && Date.now() - c.t < 600000) return c.list;
  const p = PROVIDERS[pid], key = keysOf()[pid];
  if (!p || !key) throw new Error('chybí klíč pro ' + pid);
  const r = await fetch(p.base + '/models', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(JSON.stringify(j).slice(0, 300));
  const raw = j.data || j.models || [];
  const list = raw.map(m => ({
    id: String(m.id || m.name || '').replace(/^models\//, ''),
    created: Number(m.created) || 0,
    active: m.active !== false,
    free: pid === 'openrouter' ? (String(m.pricing && m.pricing.prompt) === '0' && String(m.pricing && m.pricing.completion) === '0') : true,
    textOut: !(m.architecture && m.architecture.output_modalities) || m.architecture.output_modalities.includes('text'),
  })).filter(m => m.id && m.active && m.free && m.textOut);
  mcache[pid] = { t: Date.now(), list };
  return list;
}

function info(id) {
  const name = id.toLowerCase().split('/').pop();
  const pm = [...name.matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/g)].map(m => parseFloat(m[1]));
  const params = pm.length ? Math.max(...pm) : 0;
  const stripped = name.replace(/\d+(?:\.\d+)?b(?![a-z0-9])/g, ' ');
  const nums = (stripped.match(/\d+(?:\.\d+)?/g) || []).map(parseFloat).filter(n => n < 100);
  const version = nums.length ? nums[0] : 0;
  const fam = stripped.replace(/\d+(?:\.\d+)?/g, '').replace(/[^a-z]+/g, '-');
  const tk = new Set(name.split(/[^a-z0-9]+/));
  const has = (...w) => w.some(x => tk.has(x));
  let q;
  if (params) q = Math.log2(params);
  else if (has('ultra', 'opus', 'max', 'heavy')) q = 10;
  else if (has('pro', 'super', 'large', 'plus', 'premium')) q = 9;
  else if (has('lite', 'mini', 'nano', 'small', 'haiku', 'bolt', 'instant', 'tiny')) q = 5.5;
  else if (has('flash', 'medium', 'sonnet')) q = 7.5;
  else q = 8;
  if (has('preview', 'exp', 'experimental', 'beta', 'alpha')) q -= 0.3;
  return { name, params, version, fam, q };
}

async function rankModels(list, mode) {
  const fm = await freshMap();
  const best = new Map();
  for (const m of list) {
    if (BAD.test(m.id)) continue;
    const i = info(m.id);
    let created = m.created > 1.6e9 ? m.created : 0;
    if (!created) created = fm[i.name] || 0;
    let q = i.q;
    if (created) { const months = (Date.now() / 1000 - created) / 2.6e6; if (months > 10) q -= Math.min(3, (months - 10) * 0.2); }
    const e = { id: m.id, ...i, q, created };
    const k = e.fam + '|' + Math.round(e.params);
    const cur = best.get(k);
    if (!cur || e.version > cur.version || (e.version === cur.version && e.created > cur.created)) best.set(k, e);
  }
  const arr = [...best.values()];
  if (mode === 'fast') return arr.filter(m => m.q >= 4).sort((a, b) => Math.abs(a.q - 5.5) - Math.abs(b.q - 5.5) || b.version - a.version);
  return arr.sort((a, b) => b.q - a.q || b.version - a.version || b.created - a.created);
}

const ST = path.join(CFG_DIR, 'state.json');
let st = { cool: {}, ok: {} };
try { st = { cool: {}, ok: {}, ...JSON.parse(fs.readFileSync(ST, 'utf8')) }; } catch {}
const cool = st.cool, everOk = st.ok;
const saveSt = () => { try { fs.mkdirSync(CFG_DIR, { recursive: true }); fs.writeFileSync(ST, JSON.stringify(st)); } catch {} };
const coolKey = c => c.provider + '|' + c.model;
function penalize(c, r) {
  let ms = 300000;
  const t = r.text || '';
  if (r.status === 429) ms = /limit:\s*0/.test(t) ? 6 * 3600 * 1000 : (everOk[coolKey(c)] ? Math.min(600000, (parseInt(r.retry) || 60) * 1000) : 1200000);
  else if (r.status === 404 || r.status === 410 || r.status === 403) ms = 1800000;
  else if (r.status === 400) ms = /degraded|not found|unavailable|deprecated|no longer|decommission|not supported|does not exist|access|disabled/i.test(t) ? 1800000 : 120000;
  else if (r.status === 401) ms = 600000;
  cool[coolKey(c)] = Date.now() + ms;
  saveSt();
}

async function candidates(pid, mode) {
  const out = [], keys = keysOf();
  const add = async (p, n) => {
    try { const r = await rankModels(await listModels(p), mode); r.slice(0, n).forEach(m => out.push({ provider: p, model: m.id })); } catch {}
  };
  await add(pid, 16);
  for (const o of Object.keys(PROVIDERS)) if (o !== pid && keys[o]) await add(o, 2);
  const now = Date.now();
  return [...out.filter(c => (cool[coolKey(c)] || 0) <= now), ...out.filter(c => (cool[coolKey(c)] || 0) > now)];
}

async function tryOne(c, messages, clientSignal) {
  const p = PROVIDERS[c.provider], key = keysOf()[c.provider];
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 25000);
  const onAbort = () => ac.abort();
  clientSignal.addEventListener('abort', onAbort);
  try {
    const up = await fetch(p.base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: c.model, messages, stream: true }),
      signal: ac.signal,
    });
    clearTimeout(t);
    if (!up.ok) {
      clientSignal.removeEventListener('abort', onAbort);
      const text = await up.text().catch(() => '');
      return { ok: false, status: up.status, text: text.slice(0, 1500), retry: up.headers.get('retry-after') };
    }
    return { ok: true, up, ac };
  } catch (e) {
    clearTimeout(t);
    clientSignal.removeEventListener('abort', onAbort);
    return { ok: false, status: 0, text: String(e.message || e) };
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/katex/')) {
      const base = path.join(__dirname, 'node_modules', 'katex', 'dist');
      let rel = ''; try { rel = decodeURIComponent(url.pathname.slice(7)); } catch {}
      const f = path.normalize(path.join(base, rel));
      if (!rel || !f.startsWith(base + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('not found'); }
      const types = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };
      res.writeHead(200, { 'Content-Type': types[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(f).pipe(res);
    }
    if (url.pathname === '/api/providers') {
      const k = keysOf();
      return json(res, 200, Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name, hasKey: !!k[id] })));
    }
    if (url.pathname === '/api/keys' && req.method === 'POST') {
      const { id, key } = await readBody(req);
      if (!PROVIDERS[id]) return json(res, 400, { error: 'neznámý poskytovatel' });
      const c = loadCfg(); c.keys = c.keys || {};
      if (key) c.keys[id] = String(key).trim(); else delete c.keys[id];
      saveCfg(c); delete mcache[id];
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/models') {
      const id = url.searchParams.get('provider');
      if (!PROVIDERS[id]) return json(res, 400, { error: 'neznámý poskytovatel' });
      return json(res, 200, (await listModels(id, true)).map(m => m.id).sort());
    }
    if (url.pathname === '/api/rank') {
      const id = url.searchParams.get('provider'), mode = url.searchParams.get('mode') === 'fast' ? 'fast' : 'smart';
      if (!PROVIDERS[id]) return json(res, 400, { error: 'neznámý poskytovatel' });
      const l = (await rankModels(await listModels(id, true), mode)).slice(0, 10);
      return json(res, 200, l.map(m => ({ id: m.id, q: +m.q.toFixed(1), cool: Math.max(0, Math.round(((cool[id + '|' + m.id] || 0) - Date.now()) / 60000)) })));
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const body = await readBody(req);
      const { provider, model, messages } = body;
      const mode = body.mode === 'manual' ? 'manual' : (body.mode === 'fast' ? 'fast' : 'smart');
      if (!PROVIDERS[provider] || !keysOf()[provider]) return json(res, 400, { error: 'chybí klíč pro ' + provider });
      const cac = new AbortController();
      res.on('close', () => cac.abort());
      const cands = mode === 'manual' ? [{ provider, model }] : await candidates(provider, mode);
      if (!cands.length) return json(res, 400, { error: 'nenašel jsem žádné použitelné modely (zkontroluj klíč)' });
      const skipped = [];
      for (const c of cands.slice(0, 16)) {
        if (cac.signal.aborted) return res.end();
        const r = await tryOne(c, messages, cac.signal);
        if (!r.ok) { penalize(c, r); skipped.push({ provider: c.provider, model: c.model, why: r.status || 'síť' }); continue; }
        const ck = coolKey(c);
        if (!everOk[ck] || cool[ck]) { everOk[ck] = Date.now(); delete cool[ck]; saveSt(); }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Used': encodeURIComponent(JSON.stringify({ provider: c.provider, model: c.model, skipped })) });
        const rs = Readable.fromWeb(r.up.body);
        let fin = false, tm;
        const finish = msg => {
          if (fin) return; fin = true; clearTimeout(tm);
          if (msg) { try { res.write('data: ' + JSON.stringify({ error: { message: msg } }) + '\n\n'); } catch {} }
          try { res.end(); } catch {}
        };
        const arm = () => { clearTimeout(tm); tm = setTimeout(() => { r.ac.abort(); finish('stream se zasekl (75 s bez dat od poskytovatele)'); }, 75000); };
        arm();
        rs.on('data', c => { arm(); if (!fin) res.write(c); });
        rs.on('end', () => finish());
        rs.on('error', e => finish('spojení s poskytovatelem se přerušilo: ' + ((e && e.message) || e)));
        res.on('close', () => { fin = true; clearTimeout(tm); });
        return;
      }
      return json(res, 502, { error: 'Selhaly všechny zkoušené modely: ' + skipped.map(s => s.provider + '/' + s.model + ' (' + s.why + ')').join('; ') });
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else res.end();
  }
}).listen(8787, '127.0.0.1', () => console.log('Server běží: http://localhost:8787'));
