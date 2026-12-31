// MULTIAI-TOOLS: nástroje pro práci se soubory v pracovní složce (výchozí ~/multiai-files)
const fs = require('fs'), path = require('path');
const DEFAULT_ROOT = path.resolve(process.env.MULTIAI_FILES || path.join(process.env.HOME || '.', 'multiai-files'));
fs.mkdirSync(DEFAULT_ROOT, { recursive: true });

// Celý modul je továrna: každý chat dostane vlastní kořenovou složku (složka se vytvoří až při prvním zápisu).
function make(ROOT) {
ROOT = path.resolve(ROOT);

const MAX_TEXT_WRITE = 5 * 1024 * 1024;
const MAX_READ_FILE = 60 * 1024 * 1024;
const MAX_ZIP_TOTAL = 150 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;
const OUT_LIMIT = 12000;

const HINTS = { 'pdf-parse': 'pdf-parse@1.1.1' };
const lib = n => {
  try { return require(n); } catch {
    const pkg = n.split('/')[0];
    throw new Error('chybí balíček "' + pkg + '" (v Termuxu: cd ~/multiai && npm install ' + (HINTS[pkg] || pkg) + ')');
  }
};

// ---------- cesty a pomocné funkce ----------
function safe(p) {
  const s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\/+/, '');
  const abs = path.resolve(ROOT, s);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw new Error('cesta mimo pracovní složku');
  let probe = abs;
  while (!fs.existsSync(probe) && probe !== ROOT) probe = path.dirname(probe);
  const rr = fs.existsSync(ROOT) ? fs.realpathSync(ROOT) : ROOT, rp = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
  if (rp !== rr && !rp.startsWith(rr + path.sep)) throw new Error('cesta mimo pracovní složku (symbolický odkaz)');
  return abs;
}
const relp = abs => path.relative(ROOT, abs).split(path.sep).join('/') || '.';
const human = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const cut = (s, n = OUT_LIMIT) => s.length > n ? s.slice(0, n) + '\n…[zkráceno]' : s;
function uniq(abs) {
  if (!fs.existsSync(abs)) return abs;
  const dir = path.dirname(abs), ext = path.extname(abs), base = path.basename(abs, ext);
  for (let i = 1; i < 1000; i++) { const c = path.join(dir, base + ' (' + i + ')' + ext); if (!fs.existsSync(c)) return c; }
  throw new Error('nelze vytvořit unikátní název');
}
function place(p, overwrite) {
  const abs = safe(p);
  if (abs === ROOT) throw new Error('chybí název souboru');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (fs.existsSync(abs)) {
    if (overwrite) { if (fs.statSync(abs).isDirectory()) throw new Error('cílem je složka'); return { abs, renamed: false }; }
    return { abs: uniq(abs), renamed: true, wanted: relp(abs) };
  }
  return { abs, renamed: false };
}
const saved = (pl, what, ctx) => {
  ctx.created.push(relp(pl.abs));
  return pl.renamed ? what + ' uloženo jako ' + relp(pl.abs) + ' (' + pl.wanted + ' už existovalo; pro přepsání použij overwrite:true)' : what + ' uloženo: ' + relp(pl.abs);
};
const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const IMG = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.tiff']);

// ---------- výpis složky ----------
function listDir(rel) {
  const abs = safe(rel || '');
  if (abs === ROOT && !fs.existsSync(abs)) return [];
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('složka neexistuje: ' + (rel || '/'));
  return fs.readdirSync(abs, { withFileTypes: true })
    .filter(e => !(abs === ROOT && e.name === '.trash'))
    .map(e => {
      const full = path.join(abs, e.name);
      let st = null, link = false;
      try { link = fs.lstatSync(full).isSymbolicLink(); st = fs.statSync(full); } catch {}
      return { name: e.name, dir: !!(st && st.isDirectory()) && !link, link, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 };
    })
    .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
}
function t_list_files(a) {
  const base = String(a.path || '');
  if (!a.recursive) {
    const l = listDir(base);
    if (!l.length) return 'Složka ' + (base || '/') + ' je prázdná.';
    return 'Obsah ' + (base || '/') + ':\n' + l.map(e => e.dir ? '[složka] ' + e.name + '/' : e.name + '  (' + human(e.size) + ')').join('\n');
  }
  const out = []; let n = 0;
  const walk = (rel, depth) => {
    for (const e of listDir(rel)) {
      if (n >= 300) return;
      const p = (rel ? rel + '/' : '') + e.name; n++;
      out.push(e.dir ? '[složka] ' + p + '/' : p + '  (' + human(e.size) + ')');
      if (e.dir && depth < 6) walk(p, depth + 1);
    }
  };
  walk(base.replace(/^\/+|\/+$/g, ''), 0);
  return out.length ? out.join('\n') + (n >= 300 ? '\n…(výpis zkrácen na 300 položek)' : '') : 'Složka je prázdná.';
}

// ---------- čtení souborů ----------
async function extract(abs) {
  const ext = path.extname(abs).toLowerCase();
  const buf = fs.readFileSync(abs);
  if (ext === '.pdf') {
    const pdf = lib('pdf-parse/lib/pdf-parse.js');
    const d = await pdf(buf);
    return { text: (d.text || '').trim(), meta: d.numpages + ' stran' };
  }
  if (ext === '.docx') {
    const r = await lib('mammoth').extractRawText({ buffer: buf });
    return { text: (r.value || '').trim(), meta: 'dokument Word' };
  }
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls' || ext === '.ods') {
    const X = lib('xlsx');
    const wb = X.read(buf, { type: 'buffer' });
    let out = '';
    for (const n of wb.SheetNames) {
      const lines = X.utils.sheet_to_csv(wb.Sheets[n]).split('\n');
      out += '## List: ' + n + ' (' + lines.length + ' řádků)\n' + lines.slice(0, 500).join('\n') + (lines.length > 500 ? '\n… (dalších ' + (lines.length - 500) + ' řádků)' : '') + '\n\n';
    }
    return { text: out.trim(), meta: wb.SheetNames.length + ' listů' };
  }
  if (ext === '.pptx') {
    const { unzipSync } = lib('fflate');
    const files = unzipSync(new Uint8Array(buf), { filter: f => /^ppt\/slides\/slide\d+\.xml$/.test(f.name) });
    const names = Object.keys(files).sort((x, y) => parseInt(x.match(/(\d+)\.xml/)[1], 10) - parseInt(y.match(/(\d+)\.xml/)[1], 10));
    const text = names.map((n, i) => '## Snímek ' + (i + 1) + '\n' + [...Buffer.from(files[n]).toString('utf8').matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => decodeXml(m[1])).join(' ')).join('\n\n');
    return { text, meta: names.length + ' snímků' };
  }
  if (ext === '.zip') {
    const { unzipSync } = lib('fflate');
    const names = [];
    unzipSync(new Uint8Array(buf), { filter: f => { names.push(f.name + (f.name.endsWith('/') ? '' : '  (' + human(f.originalSize) + ')')); return false; } });
    return { text: 'Obsah archivu (' + names.length + ' položek):\n' + names.slice(0, 500).join('\n'), meta: 'zip archiv' };
  }
  if (IMG.has(ext)) return { binary: true, meta: 'obrázek ' + ext.slice(1).toUpperCase() };
  if (buf.subarray(0, 4096).includes(0)) return { binary: true, meta: 'binární soubor' };
  return { text: buf.toString('utf8') };
}
async function t_read_file(a) {
  if (Array.isArray(a.paths) && a.paths.length) {
    const per = Math.max(1500, Math.floor(30000 / a.paths.length)), parts = [];
    for (const pth of a.paths.slice(0, 12)) {
      try { parts.push(await t_read_file({ path: pth, max_chars: per })); } catch (e) { parts.push('# ' + pth + '\nChyba: ' + (e.message || e)); }
    }
    return parts.join('\n\n') + (a.paths.length > 12 ? '\n\n(zpracováno jen prvních 12 souborů)' : '');
  }
  if (!a.path) throw new Error('chybí path (nebo paths)');
  const abs = safe(a.path);
  if (!fs.existsSync(abs)) throw new Error('soubor neexistuje: ' + a.path);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error('je to složka, použij list_files');
  if (st.size > MAX_READ_FILE) throw new Error('soubor je příliš velký (' + human(st.size) + ')');
  const ex = await extract(abs);
  const rp = relp(abs);
  if (ex.binary && !ex.text) return rp + ' – ' + ex.meta + ' (' + human(st.size) + '); obsah nelze přečíst jako text.';
  const text = ex.text || '';
  const off = Math.max(0, parseInt(a.offset, 10) || 0), max = Math.min(40000, Math.max(500, parseInt(a.max_chars, 10) || OUT_LIMIT));
  const part = text.slice(off, off + max);
  let head = '# ' + rp + ' (' + (ex.meta ? ex.meta + ', ' : '') + text.length + ' znaků)';
  if (off + max < text.length) head += ' – zobrazeno ' + off + '–' + (off + part.length) + ', pro pokračování použij offset=' + (off + part.length);
  return head + '\n' + (part || '(prázdný obsah)');
}

// ---------- hledání v textu ----------
const BINEXT = new Set(['.pdf', '.docx', '.xlsx', '.xlsm', '.xls', '.ods', '.pptx', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.tiff', '.jar', '.apk', '.so', '.class', '.ttf', '.woff', '.woff2', '.mp3', '.mp4', '.mov', '.7z', '.gz', '.tar']);
function t_search_text(a) {
  const q = String(a.query || '');
  if (!q) throw new Error('chybí query');
  const icase = a.ignore_case !== false;
  let re = null;
  if (a.regex) { try { re = new RegExp(q, icase ? 'i' : ''); } catch { throw new Error('neplatný regulární výraz'); } }
  const needle = icase ? q.toLowerCase() : q;
  const base = safe(a.path || '');
  if (!fs.existsSync(base)) { if (base === ROOT) return 'Nic nenalezeno (složka je prázdná).'; throw new Error('cesta neexistuje: ' + a.path); }
  const out = []; let files = 0, hits = 0;
  const walk = abs => {
    if (hits >= 200) return;
    const ls = fs.lstatSync(abs);
    if (ls.isSymbolicLink()) return;
    if (ls.isDirectory()) {
      for (const e of fs.readdirSync(abs)) { if (e === '.trash' || e === '.git' || e === 'node_modules') continue; walk(path.join(abs, e)); }
      return;
    }
    if (ls.size > 2 * 1024 * 1024 || BINEXT.has(path.extname(abs).toLowerCase())) return;
    const buf = fs.readFileSync(abs);
    if (buf.subarray(0, 4096).includes(0)) return;
    files++;
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length && hits < 200; i++) {
      const L = lines[i].slice(0, 500);
      if (re ? re.test(L) : (icase ? L.toLowerCase() : L).includes(needle)) { hits++; out.push(relp(abs) + ':' + (i + 1) + ': ' + L.trim().slice(0, 200)); }
    }
  };
  walk(base);
  return hits ? 'Nalezeno ' + hits + ' shod (prohledáno ' + files + ' textových souborů)' + (hits >= 200 ? ', výpis zkrácen na 200' : '') + ':\n' + out.join('\n') : 'Nic nenalezeno (prohledáno ' + files + ' textových souborů).';
}

// ---------- zápis a správa souborů ----------
function t_write_file(a, ctx) {
  if (typeof a.content !== 'string') throw new Error('chybí content (text)');
  if (Buffer.byteLength(a.content) > MAX_TEXT_WRITE) throw new Error('obsah je příliš velký');
  const pl = place(a.path, a.overwrite);
  fs.writeFileSync(pl.abs, a.content);
  return saved(pl, 'Soubor', ctx) + ' (' + human(Buffer.byteLength(a.content)) + ')';
}
function t_make_dir(a, ctx) {
  const abs = safe(a.path);
  if (abs === ROOT) throw new Error('chybí název složky');
  fs.mkdirSync(abs, { recursive: true });
  return 'Složka vytvořena: ' + relp(abs);
}
function t_move_file(a, ctx) {
  const src = safe(a.from);
  if (src === ROOT || !fs.existsSync(src)) throw new Error('zdroj neexistuje: ' + a.from);
  const pl = place(a.to, a.overwrite);
  if (fs.statSync(src).isDirectory() && (pl.abs === src || pl.abs.startsWith(src + path.sep))) throw new Error('složku nelze přesunout do sebe samé');
  fs.renameSync(src, pl.abs);
  ctx.created.push(relp(pl.abs));
  return 'Přesunuto: ' + a.from + ' → ' + relp(pl.abs) + (pl.renamed ? ' (cíl už existoval, použit nový název)' : '');
}
function softDelete(rel) {
  const abs = safe(rel);
  if (abs === ROOT) throw new Error('nelze smazat kořen');
  if (!fs.existsSync(abs)) throw new Error('neexistuje: ' + rel);
  const tr = path.join(ROOT, '.trash');
  if (abs === tr || abs.startsWith(tr + path.sep)) throw new Error('už je v koši');
  fs.mkdirSync(tr, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dest = uniq(path.join(tr, stamp + '-' + path.basename(abs)));
  fs.renameSync(abs, dest);
  return relp(dest);
}
function t_delete_file(a) { const to = softDelete(a.path); return 'Přesunuto do koše: ' + a.path + ' (' + to + ')'; }

// ---------- zip ----------
function t_zip_files(a, ctx) {
  const { zipSync } = lib('fflate');
  const paths = Array.isArray(a.paths) ? a.paths : (a.paths ? [a.paths] : []);
  if (!paths.length) throw new Error('chybí paths (pole cest)');
  const files = {}; let total = 0, n = 0;
  const add = (abs, name) => {
    const st = fs.statSync(abs); total += st.size; n++;
    if (total > MAX_ZIP_TOTAL || n > MAX_ZIP_ENTRIES) throw new Error('archiv by byl příliš velký');
    const b = fs.readFileSync(abs);
    files[name] = [new Uint8Array(b.buffer, b.byteOffset, b.length), { mtime: st.mtime }];
  };
  const walk = (abs, name) => {
    if (fs.statSync(abs).isDirectory()) { for (const e of fs.readdirSync(abs)) { if (e !== '.trash') walk(path.join(abs, e), name + '/' + e); } }
    else add(abs, name);
  };
  for (const p of paths) {
    const abs = safe(p);
    if (!fs.existsSync(abs)) throw new Error('neexistuje: ' + p);
    if (abs === ROOT) { for (const e of fs.readdirSync(abs)) if (e !== '.trash') walk(path.join(abs, e), e); }
    else walk(abs, path.basename(abs));
  }
  if (!n) throw new Error('nic k zabalení (složky jsou prázdné)');
  let out = String(a.output || 'archiv.zip'); if (!/\.zip$/i.test(out)) out += '.zip';
  const pl = place(out, a.overwrite);
  fs.writeFileSync(pl.abs, Buffer.from(zipSync(files, { level: 6 })));
  return saved(pl, 'Archiv (' + n + ' souborů)', ctx) + ', velikost ' + human(fs.statSync(pl.abs).size);
}
function t_unzip_file(a, ctx) {
  const { unzipSync } = lib('fflate');
  const abs = safe(a.path);
  if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) throw new Error('archiv neexistuje: ' + a.path);
  let dest;
  if (a.dest) dest = safe(a.dest);
  else dest = uniq(path.join(path.dirname(abs), path.basename(abs, path.extname(abs))));
  if (dest === ROOT) dest = uniq(path.join(ROOT, path.basename(abs, path.extname(abs))));
  let total = 0, n = 0;
  const files = unzipSync(new Uint8Array(fs.readFileSync(abs)), {
    filter: f => { n++; total += f.originalSize; if (n > MAX_ZIP_ENTRIES || total > MAX_ZIP_TOTAL) throw new Error('archiv je příliš velký (limit)'); return !f.name.endsWith('/'); },
  });
  let ok = 0, skipped = 0, unsafe = 0;
  for (const [name, data] of Object.entries(files)) {
    const parts = name.replace(/\\/g, '/').split('/').filter(x => x && x !== '.');
    if (!parts.length || parts.includes('..') || /^[A-Za-z]:/.test(parts[0]) || name.startsWith('/')) { unsafe++; continue; }
    const target = path.join(dest, ...parts);
    if (!target.startsWith(dest + path.sep)) { unsafe++; continue; }
    try { safe(relp(target)); } catch { unsafe++; continue; }
    if (fs.existsSync(target) && !a.overwrite) { skipped++; continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(data.buffer, data.byteOffset, data.length));
    ok++;
  }
  ctx.created.push(relp(dest));
  return 'Rozbaleno ' + ok + ' souborů do ' + relp(dest) + (skipped ? '; přeskočeno ' + skipped + ' existujících (overwrite:true je přepíše)' : '') + (unsafe ? '; ' + unsafe + ' nebezpečných cest ignorováno' : '');
}

// ---------- vytváření dokumentů ----------
let hasFormula = false;
const numify = c => {
  if (c === null || c === undefined) return '';
  if (typeof c === 'object') return JSON.stringify(c);
  if (typeof c === 'string') {
    if (c.startsWith('=') && c.length > 1) { hasFormula = true; return { t: 'n', f: c.slice(1), v: 0 }; }
    if (/^-?(0|[1-9]\d*)([.,]\d+)?$/.test(c.trim())) return parseFloat(c.trim().replace(',', '.'));
  }
  return c;
};
function t_create_xlsx(a, ctx) {
  const X = lib('xlsx');
  hasFormula = false;
  let sheets = a.sheets;
  if (!Array.isArray(sheets) && Array.isArray(a.rows)) sheets = [{ name: a.name || 'List1', rows: a.rows }];
  if (!Array.isArray(sheets) || !sheets.length) throw new Error('chybí sheets: [{name, rows: [[...], ...]}]');
  const wb = X.utils.book_new(), used = new Set();
  sheets.forEach((s, i) => {
    let nm = String((s && s.name) || 'List' + (i + 1)).replace(/[\[\]:*?\/\\]/g, ' ').trim().slice(0, 31) || 'List' + (i + 1);
    for (let k = 2; used.has(nm.toLowerCase()); k++) nm = nm.slice(0, 28) + ' ' + k;
    used.add(nm.toLowerCase());
    const rows = (Array.isArray(s && s.rows) ? s.rows : []).map(r => (Array.isArray(r) ? r : [r]).map(numify));
    X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(rows), nm);
  });
  let out = String(a.path || ''); if (!/\.xlsx$/i.test(out)) out += '.xlsx';
  const pl = place(out, a.overwrite);
  let buf = Buffer.from(X.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  if (hasFormula) {
    // Excel i LibreOffice si vzorce přepočítají při otevření (uložená hodnota je jen zástupná)
    const { unzipSync, zipSync } = lib('fflate');
    const z = unzipSync(new Uint8Array(buf));
    const x = Buffer.from(z['xl/workbook.xml']).toString('utf8').replace('</workbook>', '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>');
    z['xl/workbook.xml'] = new Uint8Array(Buffer.from(x, 'utf8'));
    buf = Buffer.from(zipSync(z));
  }
  fs.writeFileSync(pl.abs, buf);
  return saved(pl, 'Excel (' + sheets.length + ' listů)', ctx);
}
async function t_create_docx(a, ctx) {
  const D = lib('docx');
  const lines = String(a.markdown || a.content || '').replace(/\r/g, '').split('\n');
  const runs = (t, extra) => String(t).split(/(\*\*[^*]+\*\*)/).filter(Boolean).map(s => /^\*\*[^*]+\*\*$/.test(s) ? new D.TextRun({ text: s.slice(2, -2), bold: true, ...extra }) : new D.TextRun({ text: s, ...extra }));
  const H = { 1: D.HeadingLevel.HEADING_1, 2: D.HeadingLevel.HEADING_2, 3: D.HeadingLevel.HEADING_3 };
  const isTbl = l => /^\s*\|.*\|\s*$/.test(l);
  const isSep = l => /^\s*\|(\s*:?-{2,}:?\s*\|)+\s*$/.test(l);
  const kids = []; let i = 0;
  while (i < lines.length) {
    const l = lines[i]; let m;
    if (!l.trim()) { i++; continue; }
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { kids.push(new D.Paragraph({ heading: H[Math.min(m[1].length, 3)], children: runs(m[2]) })); i++; continue; }
    if (isTbl(l)) {
      const rows = [];
      while (i < lines.length && isTbl(lines[i])) { if (!isSep(lines[i])) rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())); i++; }
      const nc = Math.max(...rows.map(r => r.length)), w = Math.floor(9000 / nc);
      const bd = { style: D.BorderStyle.SINGLE, size: 4, color: '999999' };
      kids.push(new D.Table({
        width: { size: w * nc, type: D.WidthType.DXA }, columnWidths: Array(nc).fill(w),
        borders: { top: bd, bottom: bd, left: bd, right: bd, insideHorizontal: bd, insideVertical: bd },
        rows: rows.map((r, ri) => new D.TableRow({ children: Array.from({ length: nc }, (_, ci) => new D.TableCell({ width: { size: w, type: D.WidthType.DXA }, children: [new D.Paragraph({ children: runs(r[ci] || '', ri === 0 ? { bold: true } : {}) })] })) })),
      }));
      kids.push(new D.Paragraph({ children: [] }));
      continue;
    }
    if ((m = l.match(/^(\s*)[-*•]\s+(.*)$/))) { kids.push(new D.Paragraph({ bullet: { level: Math.min(Math.floor(m[1].length / 2), 3) }, children: runs(m[2]) })); i++; continue; }
    kids.push(new D.Paragraph({ children: runs(l.trim()), spacing: { after: 120 } })); i++;
  }
  if (!kids.length) throw new Error('chybí markdown (text dokumentu)');
  let out = String(a.path || ''); if (!/\.docx$/i.test(out)) out += '.docx';
  const pl = place(out, a.overwrite);
  fs.writeFileSync(pl.abs, await D.Packer.toBuffer(new D.Document({ sections: [{ children: kids }] })));
  return saved(pl, 'Word dokument', ctx);
}

// ---------- registr nástrojů ----------
const S = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const str = d => ({ type: 'string', description: d });
const bool = d => ({ type: 'boolean', description: d });
const TOOL_DEFS = [
  { type: 'function', function: { name: 'list_files', description: 'List files and folders in the user workspace. Paths are relative to the workspace root.', parameters: S({ path: str('Folder path, empty = root'), recursive: bool('List subfolders too') }) } },
  { type: 'function', function: { name: 'read_file', description: 'Read a file as text. Supports text/code/csv/json, PDF, DOCX, PPTX, XLSX/XLS/ODS (all sheets) and lists ZIP contents. Long files are paged with offset. To save steps, pass several files at once in paths.', parameters: S({ path: str('File path'), paths: { type: 'array', items: { type: 'string' }, description: 'Several file paths to read at once (instead of path)' }, offset: { type: 'integer', description: 'Start character, default 0' }, max_chars: { type: 'integer', description: 'Max characters to return (500-40000), default 12000' } }, []) } },
  { type: 'function', function: { name: 'search_text', description: 'Search text/code files (recursively) for a string or regular expression. Returns file:line matches. Much cheaper than reading every file.', parameters: S({ query: str('Text or regex to find'), path: str('Folder or file to search, default whole workspace'), regex: bool('Treat query as a regular expression'), ignore_case: bool('Case-insensitive, default true') }, ['query']) } },
  { type: 'function', function: { name: 'write_file', description: 'Create a text file (txt, md, csv, json, html, code...). If the file exists it is saved under a new name unless overwrite is true.', parameters: S({ path: str('File path'), content: str('Full text content'), overwrite: bool('Replace existing file') }, ['path', 'content']) } },
  { type: 'function', function: { name: 'make_dir', description: 'Create a folder (including parents).', parameters: S({ path: str('Folder path') }, ['path']) } },
  { type: 'function', function: { name: 'move_file', description: 'Move or rename a file or folder.', parameters: S({ from: str('Source path'), to: str('Target path'), overwrite: bool('Replace existing target') }, ['from', 'to']) } },
  { type: 'function', function: { name: 'delete_file', description: 'Delete a file or folder (it is moved to the trash, not destroyed).', parameters: S({ path: str('Path to delete') }, ['path']) } },
  { type: 'function', function: { name: 'zip_files', description: 'Create a ZIP archive from files and/or folders.', parameters: S({ paths: { type: 'array', items: { type: 'string' }, description: 'Files or folders to include' }, output: str('Output archive path, e.g. archive.zip'), overwrite: bool('Replace existing archive') }, ['paths', 'output']) } },
  { type: 'function', function: { name: 'unzip_file', description: 'Extract a ZIP archive into a folder (default: folder named like the archive).', parameters: S({ path: str('Archive path'), dest: str('Destination folder (optional)'), overwrite: bool('Overwrite existing files') }, ['path']) } },
  { type: 'function', function: { name: 'create_xlsx', description: 'Create an Excel workbook. Each sheet has a name and rows (array of arrays). Strings starting with "=" become formulas, numeric strings become numbers.', parameters: S({ path: str('Output path, e.g. data.xlsx'), sheets: { type: 'array', description: 'Sheets', items: { type: 'object', properties: { name: { type: 'string' }, rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } } } } }, overwrite: bool('Replace existing file') }, ['path', 'sheets']) } },
  { type: 'function', function: { name: 'create_docx', description: 'Create a Word document from simple Markdown: # headings (1-3), paragraphs, - bullets, **bold**, and | tables |.', parameters: S({ path: str('Output path, e.g. report.docx'), markdown: str('Document text in Markdown'), overwrite: bool('Replace existing file') }, ['path', 'markdown']) } },
];
const IMPL = { list_files: t_list_files, read_file: t_read_file, search_text: t_search_text, write_file: t_write_file, make_dir: t_make_dir, move_file: t_move_file, delete_file: t_delete_file, zip_files: t_zip_files, unzip_file: t_unzip_file, create_xlsx: t_create_xlsx, create_docx: t_create_docx };
async function run(name, args) {
  const f = IMPL[name];
  if (!f) return { text: 'Chyba: neznámý nástroj ' + name, created: [] };
  const ctx = { created: [] };
  try { const text = await f(args && typeof args === 'object' ? args : {}, ctx); return { text: cut(String(text), 45000), created: ctx.created }; }
  catch (e) { return { text: 'Chyba: ' + (e && e.message || e), created: [] }; }
}

// ---------- pomocné funkce pro HTTP rozhraní ----------
function fileInfo(rel) {
  const abs = safe(rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('soubor neexistuje');
  return { abs, name: path.basename(abs), size: fs.statSync(abs).size };
}
function saveUpload(dirRel, name, stream, limit) {
  return new Promise((resolve, reject) => {
    let dirAbs;
    try { dirAbs = safe(dirRel || ''); fs.mkdirSync(dirAbs, { recursive: true }); } catch (e) { stream.resume(); return reject(e); }
    let clean = path.basename(String(name || 'soubor').replace(/\\/g, '/')).replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'soubor';
    if (clean.startsWith('.')) clean = '_' + clean;
    const target = uniq(path.join(dirAbs, clean));
    const out = fs.createWriteStream(target);
    let n = 0, dead = false;
    const fail = e => { if (dead) return; dead = true; out.destroy(); fs.unlink(target, () => {}); stream.resume(); reject(e); };
    stream.on('data', c => { if (dead) return; n += c.length; if (n > limit) fail(new Error('soubor je příliš velký')); else out.write(c); });
    stream.on('end', () => { if (!dead) out.end(); });
    stream.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => { if (!dead) resolve(relp(target)); });
  });
}
function mkdirApi(rel) { const abs = safe(rel); if (abs === ROOT) throw new Error('chybí název'); fs.mkdirSync(abs, { recursive: true }); return relp(abs); }

function countFiles() {
  let n = 0;
  const walk = d => {
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) { if (n >= 9999) return; if (e.name === '.trash') continue; if (e.isDirectory()) walk(path.join(d, e.name)); else if (e.isFile()) n++; }
  };
  if (fs.existsSync(ROOT)) walk(ROOT);
  return n;
}
return { ROOT, TOOL_DEFS, run, listDir, fileInfo, saveUpload, softDelete, mkdirApi, countFiles };
}

const base = make(DEFAULT_ROOT);
module.exports = { ...base, make, chatsDir: path.join(DEFAULT_ROOT, 'chats') };
