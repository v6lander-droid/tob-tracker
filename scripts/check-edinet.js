// EDINETの大量保有報告書・変更報告書を読み、保有目的にTOB関連の語があれば Discord に通知する
// Cloudflare Worker が平日5分ごとに edinet-check.yml を起動する
//  ・DOCS が空 → 当日の提出書類一覧から、前回以降に出た大量保有報告書をすべて確認（通常はこちら）
//  ・DOCS に「S100ZPQ5」や「S100AAAA,S100BBBB」→ その書類だけ確認（手動テスト用）
// 環境変数: EDINET_API_KEY, DISCORD_WEBHOOK, DRY_RUN=1 なら通知せずに結果を表示するだけ
//           STATE_FILE … 前回どこまで確認したかの記録（Actionsのキャッシュで次回に引き継ぐ）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const KEY = process.env.EDINET_API_KEY;
const HOOK = process.env.DISCORD_WEBHOOK;
const DRY = process.env.DRY_RUN === '1';
const KW = /公開買付|経営権|非公開化|完全子会社/;
const VIEW = 'https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?';
const STATE_FILE = process.env.STATE_FILE || '.edinet-state/seen.json';
const MAX_PER_RUN = 60;

function jstDate() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; } }
function saveState(st) { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(st)); }

// 当日の提出書類一覧から、前回以降の大量保有報告書・変更報告書（docTypeCode 350）を取り出す
async function newDocs(st) {
  const date = jstDate();
  const res = await fetch(`https://api.edinet-fsa.go.jp/api/v2/documents.json?date=${date}&type=2&Subscription-Key=${KEY}`, { signal: AbortSignal.timeout(60000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(j.results)) throw new Error(`EDINET一覧 HTTP ${res.status} ${JSON.stringify(j.metadata || {}).slice(0, 120)}`);
  const cursor = st.date === date ? st.seq || 0 : 0;
  const fresh = j.results.filter((d) => d.docTypeCode === '350' && d.seqNumber > cursor).sort((a, b) => a.seqNumber - b.seqNumber).slice(0, MAX_PER_RUN);
  console.log(`${date} の大量保有報告書 ${j.results.filter((d) => d.docTypeCode === '350').length}件（新着 ${fresh.length}件）`);
  return { date, fresh, docs: fresh.filter((d) => d.xbrlFlag === '1' && (d.withdrawalStatus || '0') === '0') };
}

function parseInput(s) {
  s = (s || '').trim();
  if (s.startsWith('[')) return JSON.parse(s).filter((d) => /^S[0-9A-Z]{7}$/.test(d.docID));
  return s.split(/[\s,]+/).filter((x) => /^S[0-9A-Z]{7}$/.test(x)).map((docID) => ({ docID }));
}

const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/\s+/g, ' ').trim();

// zipの中の PublicDoc/*.htm だけを取り出して連結する
function unzipHtml(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return '';
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const texts = [];
  for (let k = 0; k < n && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; k++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    p += 46 + nl + xl + cl;
    if (!/PublicDoc\/[^/]+\.x?html?$/i.test(name)) continue;
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) texts.push(data.toString('utf8'));
    else if (method === 8) texts.push(zlib.inflateRawSync(data).toString('utf8'));
  }
  return texts.join('\n');
}

async function download(docID) {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`https://api.edinet-fsa.go.jp/api/v2/documents/${docID}?type=1&Subscription-Key=${KEY}`, { signal: AbortSignal.timeout(60000) });
      const buf = Buffer.from(await res.arrayBuffer());
      if (res.ok && buf[0] === 0x50 && buf[1] === 0x4b) return buf;
      console.log(`${docID}: HTTP ${res.status}（zipではない）`);
      if (res.status === 404) return null;
    } catch (e) { console.log(`${docID}: ${e.message}`); }
    await new Promise((r) => setTimeout(r, 5000));
  }
  return null;
}

function judge(text) {
  let hit = '', first = '';
  for (let i = text.indexOf('保有目的'); i >= 0; i = text.indexOf('保有目的', i + 4)) {
    let seg = text.slice(i + 4, i + 4000).replace(/^[】\s]+/, '');
    const end = seg.search(/【|（[３3]）|\([３3]\)|重要提案行為/);
    if (end >= 0) seg = seg.slice(0, end);
    seg = seg.trim();
    if (!first && seg) first = seg;
    if (KW.test(seg)) { hit = seg; break; }
  }
  const name = (text.match(/発行者の名称\s*(\S+)/) || [])[1] || '';
  const code = (text.match(/証券コード\s*([0-9A-Z]{4})/) || [])[1] || '';
  const filer = (text.match(/氏名又は名称】?\s*([^\s】]+)/) || [])[1] || '';
  let purpose = '';
  if (hit) {
    const k = hit.search(KW);
    purpose = (k > 100 ? '…' : '') + hit.slice(Math.max(0, k - 100), k + 200) + (hit.length > k + 200 ? '…' : '');
  }
  return { hit: !!hit, name, code, filer, purpose, first: first.slice(0, 200) };
}

async function notify(d, r) {
  const res = await fetch(HOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'TOB速報',
      allowed_mentions: { parse: [] },
      content: `🔎 EDINET【TOB検討の可能性】${r.code ? r.code + ' ' : ''}${r.name}`,
      embeds: [{
        title: `${d.docDescription || '大量保有報告書'}（提出者: ${d.filerName || r.filer || '不明'}）`.slice(0, 250),
        url: `${VIEW}${d.docID},,`,
        description: `${d.submitDateTime ? d.submitDateTime.slice(11, 16) + ' 提出\n' : ''}保有目的: ${r.purpose}`.slice(0, 1000),
        color: 0x5865f2,
      }],
    }),
  });
  if (!res.ok) throw new Error(`Discord送信失敗 HTTP ${res.status}`);
}

(async () => {
  if (!KEY) throw new Error('EDINET_API_KEY が未設定です');
  const manual = parseInput(process.env.DOCS);
  let docs = manual, st = null, scan = null;
  if (!manual.length) { st = loadState(); scan = await newDocs(st); docs = scan.docs; }
  console.log(`確認する書類 ${docs.length}件`);
  let failed = 0, last = null;
  for (const d of docs) {
    const buf = await download(d.docID);
    if (!buf) { failed++; continue; }
    const r = judge(strip(unzipHtml(buf)));
    console.log(`${d.docID} ${r.code} ${r.name} ← ${d.filerName || r.filer}: ${r.hit ? '★通知対象' : '対象外'}（保有目的: ${r.hit ? r.purpose : r.first}）`);
    if (r.hit && !DRY) {
      if (!HOOK) throw new Error('DISCORD_WEBHOOK が未設定です');
      await notify(d, r);
    }
  }
  // 一覧から確認した分は、次回は飛ばす（取得に失敗した書類があっても先へ進む。失敗はログに残す）
  if (scan && scan.fresh.length && !DRY) { last = scan.fresh[scan.fresh.length - 1].seqNumber; saveState({ date: scan.date, seq: last }); }
  if (failed) { console.log(`取得できなかった書類 ${failed}件`); process.exitCode = 1; }
})().catch((e) => { console.error(e.message); process.exit(1); });
