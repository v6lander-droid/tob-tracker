// EDINET API v2 から公開買付(TOB)関連書類を取得し data/tob.json に蓄積する
// 必要: 環境変数 EDINET_API_KEY（GitHub Secrets）
// 任意: INITIAL_DAYS（初回の遡り日数, 既定180）, data/edinetcode.csv（EDINETコード一覧, UTF-8）
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const API_KEY = process.env.EDINET_API_KEY;
const _days = parseInt(process.env.INITIAL_DAYS || '180', 10);
const INITIAL_DAYS = Number.isFinite(_days) ? Math.min(Math.max(_days, 1), 365) : 180;
const OVERLAP_DAYS = 5; // 前回取得日から少し重ねて取り直す
const DATA_PATH = path.join(__dirname, '..', 'data', 'tob.json');
const CODELIST_PATH = path.join(__dirname, '..', 'data', 'edinetcode.csv');

if (!API_KEY) {
  console.error('EDINET_API_KEY が未設定です');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ymd = (d) => {
  const j = new Date(d.getTime() + 9 * 3600 * 1000); // JST
  return j.toISOString().slice(0, 10);
};

// ---- 既存データ読み込み ----
let store = { updatedAt: null, lastDate: null, deals: [] };
if (fs.existsSync(DATA_PATH)) {
  try { store = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')); } catch (e) { console.warn('tob.json 読込失敗、新規作成します'); }
}
const dealMap = new Map(store.deals.map((d) => [d.id, d]));

// ---- EDINETコード一覧（名前・証券コード補完用） ----
const codeMap = new Map();
if (fs.existsSync(CODELIST_PATH)) {
  const lines = fs.readFileSync(CODELIST_PATH, 'utf8').split(/\r?\n/);
  const parse = (line) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  };
  const hIdx = lines.findIndex((l) => l.includes('ＥＤＩＮＥＴコード') || l.includes('EDINETコード'));
  if (hIdx >= 0) {
    const head = parse(lines[hIdx]);
    const iCode = head.findIndex((h) => /ＥＤＩＮＥＴコード|EDINETコード/.test(h));
    const iName = head.findIndex((h) => h === '提出者名');
    const iSec = head.findIndex((h) => h.includes('証券コード'));
    for (let i = hIdx + 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const r = parse(lines[i]);
      if (r[iCode]) codeMap.set(r[iCode], { name: r[iName] || '', sec: (r[iSec] || '').slice(0, 4) });
    }
    console.log(`EDINETコード一覧: ${codeMap.size}件`);
  }
} else {
  console.log('EDINETコード一覧なし（意見表明報告書から名前を補完します）');
}

// ---- 書類の分類 ----
function classify(desc) {
  if (!desc) return null;
  if (desc.startsWith('訂正')) return desc.includes('公開買付届出書') ? 'amend' : null; // 価格引上げ・期間延長
  if (desc.includes('公開買付撤回届出書')) return 'withdraw';
  if (desc.includes('公開買付報告書')) return 'report';
  if (desc.includes('公開買付届出書')) return 'filing';
  if (desc.includes('意見表明報告書')) return 'opinion';
  return null;
}

const opinions = []; // 対象会社自身が出す書類（名前・証券コードの補完用）

function upsert(doc, kind) {
  const date = (doc.submitDateTime || '').slice(0, 10);
  if (kind === 'opinion') {
    opinions.push({ edinet: doc.edinetCode, name: doc.filerName, sec: (doc.secCode || '').slice(0, 4) });
    return;
  }
  const target = doc.subjectEdinetCode || doc.issuerEdinetCode || doc.edinetCode;
  const buyer = doc.edinetCode;
  const id = `${target}|${buyer}`;
  let d = dealMap.get(id);
  if (kind === 'amend' && !d) return; // 届出書が取得範囲外の訂正は無視
  // 同じ組み合わせでも届出日が大きく離れていれば別案件扱い
  if (d && kind === 'filing' && d.filedDate && d.status !== 'active') {
    const gap = (new Date(date) - new Date(d.filedDate)) / 86400000;
    if (gap > 120) { d = null; }
  }
  if (!d) {
    d = {
      id: dealMap.has(id) ? `${id}|${date}` : id,
      targetEdinet: target, targetName: '', targetCode: '',
      buyerEdinet: buyer, buyerName: doc.filerName || '',
      selfTender: target === buyer,
      filedDate: null, reportDate: null, withdrawDate: null,
      status: 'active', docs: [],
    };
    dealMap.set(d.id, d);
  }
  if (!d.docs.some((x) => x.docID === doc.docID)) d.docs.push({ docID: doc.docID, kind, date });
  if (kind === 'filing' && (!d.filedDate || date < d.filedDate)) d.filedDate = date;
  if (kind === 'report') d.reportDate = date;
  if (kind === 'withdraw') d.withdrawDate = date;
  const filerSec = (doc.secCode || '').slice(0, 4);
  if (d.selfTender) { d.targetName = doc.filerName || d.targetName; d.targetCode = filerSec || d.targetCode; }
  if (!d.buyerCode && filerSec) d.buyerCode = filerSec; // 届出・報告・撤回の提出者＝買付者
  if (!d.buyerName && doc.filerName) d.buyerName = doc.filerName;
}

// ---- 株価取得（Yahoo → Stooq の順に試す） ----
const CODE_RE = /^\d{3}[0-9A-Z]$/;
async function fetchPrice(code) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.T?range=5d&interval=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const j = await r.json();
      const res = j && j.chart && j.chart.result && j.chart.result[0];
      const m = res && res.meta;
      if (m && typeof m.regularMarketPrice === 'number') {
        const closes = ((res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close) || []).filter((v) => typeof v === 'number');
        const prev = closes.length >= 2 ? closes[closes.length - 2] : null;
        return { price: m.regularMarketPrice, prev, date: m.regularMarketTime ? ymd(new Date(m.regularMarketTime * 1000)) : null };
      }
    }
  } catch (e) { /* フォールバックへ */ }
  try {
    const r = await fetch(`https://stooq.com/q/l/?s=${encodeURIComponent(code.toLowerCase())}.jp&f=sd2c&h&e=csv`, { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const line = (await r.text()).trim().split(/\r?\n/)[1] || '';
      const [, date, close] = line.split(',');
      const price = parseFloat(close);
      if (Number.isFinite(price)) return { price, prev: null, date: /^\d{4}-\d\d-\d\d$/.test(date) ? date : null };
    }
  } catch (e) { /* 取得不可 */ }
  return null;
}

// ---- TOB価格・買付期間の読み取り（届出書・訂正届出書の本文から） ----
const z2h = (s) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/，/g, ',').replace(/．/g, '.');
const htmlToText = (h) => z2h(h.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&').replace(/\s+/g, ' '));
function toISO(y, m, d) {
  y = String(y).replace(/\s/g, '');
  let yr;
  if (y.startsWith('令和')) yr = 2018 + (y === '令和元' ? 1 : parseInt(y.slice(2), 10));
  else if (y.startsWith('平成')) yr = 1988 + (y === '平成元' ? 1 : parseInt(y.slice(2), 10));
  else yr = parseInt(y, 10);
  if (!yr || yr < 2000 || yr > 2100) return null;
  return `${yr}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
const PRICE_RE = /1株(?:につき|当たり|あたり)[\s、,:：]*(?:金)?\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*円/;
const Y = '((?:令和|平成)\\s*(?:\\d{1,2}|元)|\\d{4})';
const PERIOD_RE = new RegExp(Y + '\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*日[^。]{0,40}?から\\s*' + Y + '\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*日');
function parseTob(text, loose) {
  const out = {};
  let i = text.indexOf('買付け等の価格');
  while (i >= 0 && out.price == null) {
    const m = text.slice(i, i + 4000).match(PRICE_RE);
    if (m) { const v = parseFloat(m[1].replace(/,/g, '')); if (v > 0 && v < 1e7) out.price = v; }
    i = text.indexOf('買付け等の価格', i + 1);
  }
  if (out.price == null && loose) {
    const m = text.match(PRICE_RE);
    if (m) { const v = parseFloat(m[1].replace(/,/g, '')); if (v > 0 && v < 1e7) out.price = v; }
  }
  let j = text.indexOf('買付け等の期間');
  while (j >= 0 && !out.endDate) {
    const m = text.slice(j, j + 2000).match(PERIOD_RE);
    if (m) { out.startDate = toISO(m[1], m[2], m[3]); out.endDate = toISO(m[4], m[5], m[6]); }
    j = text.indexOf('買付け等の期間', j + 1);
  }
  if (!out.endDate && loose) {
    const m = text.match(PERIOD_RE);
    if (m) { out.startDate = toISO(m[1], m[2], m[3]); out.endDate = toISO(m[4], m[5], m[6]); }
  }
  return out;
}
// 訂正届出書は「訂正後」の部分だけを見る（最後に見つかった値を採用）
function parseAmend(text) {
  const out = {};
  for (const seg of text.split('訂正後').slice(1).map((x) => x.split('訂正前')[0])) {
    const r = parseTob(seg, true);
    if (r.price != null) out.price = r.price;
    if (r.endDate) out.endDate = r.endDate;
  }
  return out;
}
async function fetchDocText(docID) {
  if (!/^S[0-9A-Z]{7}$/.test(docID)) throw new Error('不正な書類ID');
  const url = `https://api.edinet-fsa.go.jp/api/v2/documents/${docID}?type=1&Subscription-Key=${API_KEY}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.slice(0, 2).toString() !== 'PK') throw new Error('zip以外の応答');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edinet-'));
  try {
    const zp = path.join(dir, 'd.zip');
    fs.writeFileSync(zp, buf);
    execFileSync('unzip', ['-o', '-q', zp, '-d', path.join(dir, 'x')]);
    const files = [];
    const walk = (p) => { for (const f of fs.readdirSync(p, { withFileTypes: true })) { const fp = path.join(p, f.name); if (f.isDirectory()) walk(fp); else if (fp.includes('PublicDoc') && /\.html?$/i.test(f.name)) files.push(fp); } };
    walk(path.join(dir, 'x'));
    files.sort();
    return files.map((f) => htmlToText(fs.readFileSync(f, 'utf8'))).join(' ');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
async function fetchDay(date) {
  const url = `https://api.edinet-fsa.go.jp/api/v2/documents.json?date=${date}&type=2&Subscription-Key=${API_KEY}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j.metadata && j.metadata.status && j.metadata.status !== '200') throw new Error(`API ${j.metadata.status} ${j.metadata.message}`);
      return j.results || [];
    } catch (e) {
      console.warn(`${date} 取得失敗(${attempt + 1}/3): ${e.message}`);
      await sleep(3000);
    }
  }
  return null;
}

(async () => {
  const today = new Date();
  let start;
  if (store.lastDate) {
    start = new Date(store.lastDate + 'T00:00:00+09:00');
    start.setDate(start.getDate() - OVERLAP_DAYS);
  } else {
    start = new Date(today); start.setDate(start.getDate() - INITIAL_DAYS);
  }

  let hits = 0; let lastOk = store.lastDate;
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    const dow = new Date(d.getTime() + 9 * 3600 * 1000).getUTCDay();
    const date = ymd(d);
    if (dow === 0 || dow === 6) continue;
    const results = await fetchDay(date);
    if (results === null) { console.warn(`${date} スキップ`); await sleep(1000); continue; }
    for (const doc of results) {
      if (doc.withdrawalStatus === '1') continue;
      const kind = classify(doc.docDescription);
      if (!kind) continue;
      upsert(doc, kind); hits++;
    }
    lastOk = date;
    await sleep(1000);
  }

  // ---- 名前・証券コード補完とステータス確定 ----
  for (const d of dealMap.values()) {
    const t = codeMap.get(d.targetEdinet);
    if (t) { d.targetName = d.targetName || t.name; d.targetCode = d.targetCode || t.sec; }
    const b = codeMap.get(d.buyerEdinet);
    if (b) { d.buyerName = d.buyerName || b.name; d.buyerCode = d.buyerCode || b.sec; }
    if (d.selfTender) d.buyerCode = d.targetCode;
    const op = opinions.find((o) => o.edinet === d.targetEdinet);
    if (op) { d.targetName = d.targetName || op.name; d.targetCode = d.targetCode || op.sec; }
    d.status = d.withdrawDate ? 'withdrawn' : d.reportDate ? 'done' : 'active';
    d.docs.sort((a, b) => a.date.localeCompare(b.date));
  }

  // 報告書・撤回だけで届出書が範囲外の案件は届出日不明のまま残す
  const deals = [...dealMap.values()].sort((a, b) =>
    (b.reportDate || b.withdrawDate || b.filedDate || '').localeCompare(a.reportDate || a.withdrawDate || a.filedDate || ''));

  // TOB価格・期間（未解析の届出書・訂正届出書のみ）
  const MAX_PARSE = 150;
  let parsed = 0; let priceFound = 0;
  for (const d of deals) {
    d.parsedDocs = d.parsedDocs || [];
    for (const doc of d.docs.filter((x) => (x.kind === 'filing' || x.kind === 'amend') && !d.parsedDocs.includes(x.docID))) {
      if (parsed >= MAX_PARSE) break;
      try {
        const text = await fetchDocText(doc.docID);
        parsed++;
        const r = doc.kind === 'amend' ? parseAmend(text) : parseTob(text, true);
        if (r.price != null) { d.tobPrice = r.price; priceFound++; }
        if (r.endDate) d.tobEnd = r.endDate;
        if (r.startDate && doc.kind === 'filing') d.tobStart = r.startDate;
        if (doc.kind === 'filing' && r.price == null) console.warn(`${doc.docID}（${d.targetName}）TOB価格が見つかりませんでした`);
        d.parsedDocs.push(doc.docID);
      } catch (e) {
        console.warn(`${doc.docID} 解析失敗: ${e.message}`);
      }
      await sleep(1000);
    }
  }
  console.log(`TOB価格: 書類${parsed}件を解析、価格取得${priceFound}件`);

  // 買収する側・される側の両方の株価を取得（失敗時は前回値を残す）
  const prices = { ...(store.prices || {}) };
  const codes = new Set();
    for (const d of deals) for (const c of [d.targetCode, d.buyerCode]) if (c && CODE_RE.test(c)) codes.add(c);
  try { // TDnet速報に出た銘柄の株価も取る
    const td = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'tdnet.json'), 'utf8'));
    for (const x of td.items || []) if (x.code && CODE_RE.test(x.code)) codes.add(x.code);
  } catch (e) { /* tdnet.json なし */ }
  let pOk = 0;
  for (const c of codes) {
    const p = await fetchPrice(c);
    if (p) { prices[c] = p; pOk++; }
    await sleep(400);
  }
  console.log(`株価: ${pOk}/${codes.size}銘柄取得`);

  const out = { updatedAt: new Date().toISOString(), lastDate: lastOk, deals, prices };
  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(DATA_PATH, JSON.stringify(out, null, 1));
  const c = (s) => deals.filter((x) => x.status === s).length;
  console.log(`TOB関連書類 ${hits}件 / 案件 ${deals.length}件（実施未 ${c('active')}・実施済み ${c('done')}・撤回 ${c('withdrawn')}）`);
})();
