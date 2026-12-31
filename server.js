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
const readBody = req => new Promise(r => { let d = '', n = 0; req.on('data', c => { n += c.length; if (n > 30 * 1024 * 1024) { req.destroy(); r({}); return; } d += c; }); req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch { r({}); } }); });
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const PORT = parseInt(process.env.PORT, 10) || 8787;
const ORIGIN_RE = new RegExp('^http://(localhost|127\\.0\\.0\\.1):' + PORT + '$');
let T = null;
try { T = require('./tools'); } catch (e) { console.log('Nástroje pro soubory nejsou k dispozici:', e.message); }

// ---------- chaty: uložení na serveru + vlastní složka souborů pro každý chat ----------
const CHATS = path.join(CFG_DIR, 'chats'), CTRASH = path.join(CFG_DIR, 'chats-trash');
const okId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{6,48}$/.test(id);
const toolsCache = new Map();
function tc(id) {
  if (!T) return null;
  if (!id) return T;
  if (!okId(id)) throw new Error('neplatné id chatu');
  if (!toolsCache.has(id)) toolsCache.set(id, T.make(path.join(T.chatsDir, id)));
  return toolsCache.get(id);
}
function readMeta(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4096), n = fs.readSync(fd, b, 0, 4096, 0), t = b.toString('utf8', 0, n), i = t.indexOf('\n');
    return JSON.parse(i < 0 ? t : t.slice(0, i));
  } finally { fs.closeSync(fd); }
}
function listChats(dir, withFiles) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try { const m = readMeta(path.join(dir, f)); if (okId(m.id)) { if (withFiles && T) m.files = tc(m.id).countFiles(); out.push(m); } } catch {}
  }
  return out.sort((a, b) => (b.updated || 0) - (a.updated || 0));
}
function saveChat(chat) {
  if (!chat || !okId(chat.id)) throw new Error('neplatné id chatu');
  fs.mkdirSync(CHATS, { recursive: true });
  const meta = { id: chat.id, title: String(chat.title || 'Nový chat').slice(0, 80), created: Number(chat.created) || Date.now(), updated: Date.now(), tools: !!chat.tools, preview: String(chat.preview || '').slice(0, 120) };
  chat.updated = meta.updated; chat.title = meta.title; chat.created = meta.created;
  const f = path.join(CHATS, chat.id + '.json'), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta) + '\n' + JSON.stringify(chat));
  fs.renameSync(tmp, f);
  return meta;
}
function loadChat(id) {
  if (!okId(id)) throw new Error('neplatné id chatu');
  const f = path.join(CHATS, id + '.json');
  if (!fs.existsSync(f)) throw new Error('chat neexistuje');
  const t = fs.readFileSync(f, 'utf8');
  return JSON.parse(t.slice(t.indexOf('\n') + 1));
}
const mv = (a, b) => { try { fs.renameSync(a, b); } catch (e) { if (e.code === 'EXDEV') { fs.cpSync(a, b, { recursive: true }); fs.rmSync(a, { recursive: true, force: true }); } else throw e; } };
const filesDir = id => T ? path.join(T.chatsDir, id) : null;
function deleteChat(id) {
  if (!okId(id)) throw new Error('neplatné id chatu');
  const f = path.join(CHATS, id + '.json');
  if (!fs.existsSync(f)) throw new Error('chat neexistuje');
  fs.mkdirSync(CTRASH, { recursive: true });
  mv(f, path.join(CTRASH, id + '.json'));
  const d = filesDir(id);
  if (d && fs.existsSync(d)) { const dst = path.join(CTRASH, id + '-files'); fs.rmSync(dst, { recursive: true, force: true }); mv(d, dst); }
  toolsCache.delete(id);
}
function restoreChat(id) {
  if (!okId(id)) throw new Error('neplatné id chatu');
  const f = path.join(CTRASH, id + '.json');
  if (!fs.existsSync(f)) throw new Error('chat v koši neexistuje');
  if (fs.existsSync(path.join(CHATS, id + '.json'))) throw new Error('chat s tímto id už existuje');
  fs.mkdirSync(CHATS, { recursive: true });
  mv(f, path.join(CHATS, id + '.json'));
  const src = path.join(CTRASH, id + '-files'), d = filesDir(id);
  if (d && fs.existsSync(src) && !fs.existsSync(d)) { fs.mkdirSync(path.dirname(d), { recursive: true }); mv(src, d); }
}
function purgeChat(id) {
  if (!okId(id)) throw new Error('neplatné id chatu');
  fs.rmSync(path.join(CTRASH, id + '.json'), { force: true });
  fs.rmSync(path.join(CTRASH, id + '-files'), { recursive: true, force: true });
}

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
let st = { cool: {}, ok: {}, noTools: {} };
try { st = { cool: {}, ok: {}, noTools: {}, ...JSON.parse(fs.readFileSync(ST, 'utf8')) }; } catch {}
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


const AGENT_SYS = 'Máš přístup k pracovní složce uživatele přes nástroje (soubory, zip, tabulky, dokumenty, PDF). Cesty jsou relativní ke kořeni složky. Postup: když potřebuješ vědět, co v ní je, zavolej list_files; obsah čti přes read_file (zvládne i PDF, DOCX, PPTX, XLSX); nové soubory vytvářej přes write_file, create_xlsx, create_docx a zip_files. Soubory nepřepisuj, pokud o to uživatel výslovně nepožádal (nástroje při kolizi názvu soubor samy uloží pod novým názvem). Smazání jde do koše. Když nástroj vrátí chybu, oprav argumenty a zkus to znovu. Šetři kroky: více souborů čti najednou (read_file s paths) a ve složkách hledej pomocí search_text. Tvrď jen to, co jsi skutečně ověřil přečtením souborů, nic si nevymýšlej. Pokud úkol nestihneš dokončit, napiš přesně, co jsi zjistil a co zbývá. Až budeš hotový, stručně napiš, co jsi udělal, a uveď názvy vytvořených souborů. Odpovídej ve stejném jazyce, v jakém píše uživatel.';
const MAX_ROUNDS = 25;
function shorten(v) {
  if (typeof v === 'string') return v.length > 80 ? v.slice(0, 80) + '…' : v;
  if (Array.isArray(v)) return v.slice(0, 8).map(shorten);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).slice(0, 10)) o[k] = shorten(v[k]); return o; }
  return v;
}
function compact(msgs) {
  const LIMIT = 48000;
  const size = () => msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
  if (size() <= LIMIT) return;
  const idx = []; msgs.forEach((m, i) => { if (m.role === 'tool') idx.push(i); });
  for (const i of idx.slice(0, -1)) {
    if (msgs[i].content.length > 400) msgs[i].content = msgs[i].content.slice(0, 300) + '\n…[starší výsledek zkrácen, aby se vešel do kontextu; přečti znovu, pokud ho potřebuješ]';
    if (size() <= LIMIT) return;
  }
}
async function chatOnce(c, msgs, tools, signal) {
  const p = PROVIDERS[c.provider], key = keysOf()[c.provider];
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 120000);
  const onAbort = () => ac.abort();
  signal.addEventListener('abort', onAbort);
  try {
    const body = { model: c.model, messages: msgs, stream: false };
    if (tools) { body.tools = tools; body.tool_choice = 'auto'; }
    const r = await fetch(p.base + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body), signal: ac.signal });
    const txt = await r.text();
    if (!r.ok) return { ok: false, status: r.status, text: txt.slice(0, 1500), retry: r.headers.get('retry-after') };
    let j; try { j = JSON.parse(txt); } catch { return { ok: false, status: 0, text: 'neplatná odpověď (není JSON)' }; }
    const msg = j.choices && j.choices[0] && j.choices[0].message;
    if (!msg) return { ok: false, status: 0, text: 'prázdná odpověď: ' + txt.slice(0, 200) };
    return { ok: true, msg };
  } catch (e) { return { ok: false, status: 0, text: String(e.message || e) }; }
  finally { clearTimeout(t); signal.removeEventListener('abort', onAbort); }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // ochrana: jen localhost, žádné cizí weby (CSRF / DNS rebinding)
  const hostH = (req.headers.host || '').toLowerCase();
  if (hostH !== 'localhost:' + PORT && hostH !== '127.0.0.1:' + PORT) { res.writeHead(403); return res.end('forbidden'); }
  if (req.headers.origin && !ORIGIN_RE.test(req.headers.origin)) { res.writeHead(403); return res.end('forbidden'); }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-multiai'] !== '1') { res.writeHead(403); return res.end('forbidden'); }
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
    if (url.pathname === '/api/chats' && req.method === 'GET') return json(res, 200, { chats: listChats(CHATS, true) });
    if (url.pathname === '/api/chats/trash' && req.method === 'GET') return json(res, 200, { chats: listChats(CTRASH, false) });
    if (url.pathname === '/api/chats/get' && req.method === 'GET') return json(res, 200, loadChat(url.searchParams.get('id')));
    if (url.pathname === '/api/chats/save' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, { meta: saveChat(b.chat) }); }
    if (url.pathname === '/api/chats/delete' && req.method === 'POST') { deleteChat((await readBody(req)).id); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/chats/restore' && req.method === 'POST') { restoreChat((await readBody(req)).id); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/chats/purge' && req.method === 'POST') { purgeChat((await readBody(req)).id); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/tools') return json(res, 200, { available: !!T, root: T ? T.ROOT : '' });
    if (url.pathname === '/api/files' || url.pathname === '/api/file' || url.pathname === '/api/upload' || url.pathname.startsWith('/api/files/')) {
      if (!T) return json(res, 501, { error: 'Nástroje pro soubory nejsou k dispozici (chybí tools.js nebo balíčky)' });
      if (url.pathname === '/api/files' && req.method === 'GET') {
        const dir = url.searchParams.get('path') || '';
        return json(res, 200, { path: dir, entries: tc(url.searchParams.get('chat')).listDir(dir) });
      }
      if (url.pathname === '/api/file' && req.method === 'GET') {
        const fi = tc(url.searchParams.get('chat')).fileInfo(url.searchParams.get('path') || '');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fi.size, 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fi.name), 'X-Content-Type-Options': 'nosniff' });
        return fs.createReadStream(fi.abs).pipe(res);
      }
      if (url.pathname === '/api/upload' && req.method === 'POST') {
        try { const pth = await tc(url.searchParams.get('chat')).saveUpload(url.searchParams.get('dir') || '', url.searchParams.get('name') || 'soubor', req, 50 * 1024 * 1024); return json(res, 200, { path: pth }); }
        catch (e) { return json(res, String(e.message).includes('velký') ? 413 : 400, { error: e.message }); }
      }
      if (url.pathname === '/api/files/delete' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, { trash: tc(b.chat).softDelete(b.path) }); }
      if (url.pathname === '/api/files/mkdir' && req.method === 'POST') { const b = await readBody(req); return json(res, 200, { path: tc(b.chat).mkdirApi(b.path) }); }
    }
    if (url.pathname === '/api/agent' && req.method === 'POST') {
      if (!T) return json(res, 501, { error: 'Nástroje pro soubory nejsou k dispozici (chybí tools.js nebo balíčky)' });
      const body = await readBody(req);
      const { provider, model } = body;
      const mode = body.mode === 'manual' ? 'manual' : (body.mode === 'fast' ? 'fast' : 'smart');
      if (!PROVIDERS[provider] || !keysOf()[provider]) return json(res, 400, { error: 'chybí klíč pro ' + provider });
      if (!Array.isArray(body.messages)) return json(res, 400, { error: 'chybí messages' });
      const TT = tc(body.chat);
      const cac = new AbortController();
      res.on('close', () => cac.abort());
      let cands = mode === 'manual' ? [{ provider, model }] : await candidates(provider, mode);
      if (mode !== 'manual') { const lim = Date.now() - 7 * 86400000; cands = cands.filter(c => !(st.noTools[coolKey(c)] > lim)); }
      if (!cands.length) return json(res, 400, { error: 'nenašel jsem model, který podporuje nástroje' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = o => { if (!res.writableEnded) res.write('data: ' + JSON.stringify(o) + '\n\n'); };
      const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
      res.on('close', () => clearInterval(ping));
      const msgs = body.messages.map(m => ({ ...m }));
      if (msgs[0] && msgs[0].role === 'system') msgs[0].content = msgs[0].content + '\n\n' + AGENT_SYS; else msgs.unshift({ role: 'system', content: AGENT_SYS });
      const skipped = []; let rounds = 0, finalText = null, used = '', lastC = null;
      try {
        outer: for (const c of cands.slice(0, 12)) {
          while (rounds < MAX_ROUNDS) {
            if (cac.signal.aborted) break outer;
            compact(msgs);
            const r = await chatOnce(c, msgs, TT.TOOL_DEFS, cac.signal);
            if (!r.ok) {
              if (cac.signal.aborted) break outer;
              penalize(c, r);
              if ([400, 404, 422].includes(r.status) && /tool|function/i.test(r.text)) { st.noTools[coolKey(c)] = Date.now(); saveSt(); }
              skipped.push({ provider: c.provider, model: c.model, why: r.status || 'síť' });
              continue outer;
            }
            const ck = coolKey(c); lastC = c;
            if (!everOk[ck] || cool[ck]) { everOk[ck] = Date.now(); delete cool[ck]; saveSt(); }
            if (used !== ck) { used = ck; send({ used: { provider: c.provider, model: c.model, skipped } }); }
            const m = r.msg, calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
            if (!calls.length) { finalText = String(m.content || ''); break outer; }
            rounds++;
            calls.forEach((tc, i) => { if (!tc.id) tc.id = 'call_' + rounds + '_' + i; });
            msgs.push({ role: 'assistant', content: m.content || null, tool_calls: calls });
            for (const tc of calls) {
              const name = tc.function && tc.function.name;
              let args = {}, bad = '';
              try { args = JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch { bad = 'neplatný JSON v argumentech'; }
              const out = bad ? { text: 'Chyba: ' + bad, created: [] } : await TT.run(name, args);
              send({ tool: { name, args: shorten(args), result: out.text.slice(0, 400), created: out.created } });
              msgs.push({ role: 'tool', tool_call_id: tc.id, name, content: out.text });
            }
          }
          if (rounds >= MAX_ROUNDS) break;
        }
        if (finalText === null && rounds >= MAX_ROUNDS && lastC && !cac.signal.aborted) {
          msgs.push({ role: 'user', content: 'Dosáhl jsi limitu kroků. Napiš česky a věcně: 1) konkrétní zjištění (jen to, co jsi skutečně přečetl nástroji, s názvy souborů), 2) co zbývá prověřit. Nic si nevymýšlej.' });
          compact(msgs);
          const r = await chatOnce(lastC, msgs, null, cac.signal);
          if (r.ok) { finalText = String(r.msg.content || ''); send({ limit: MAX_ROUNDS }); }
        }
      } catch (e) { send({ error: { message: String(e.message || e) } }); }
      clearInterval(ping);
      if (finalText !== null && finalText.trim()) { send({ choices: [{ delta: { content: finalText } }] }); send({ choices: [{ delta: {}, finish_reason: 'stop' }] }); if (!res.writableEnded) res.write('data: [DONE]\n\n'); }
      else if (finalText !== null) send({ error: { message: 'model nevrátil žádný text' } });
      else if (!cac.signal.aborted) send({ error: { message: rounds >= MAX_ROUNDS ? 'dosažen limit kroků (' + MAX_ROUNDS + ')' : 'Selhaly všechny zkoušené modely: ' + skipped.map(x => x.provider + '/' + x.model + ' (' + x.why + ')').join('; ') } });
      res.end();
      return;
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
}).listen(PORT, '127.0.0.1', () => console.log('Server běží: http://localhost:' + PORT + (T ? '  (soubory: ' + T.ROOT + ')' : '  (bez nástrojů pro soubory)')));
