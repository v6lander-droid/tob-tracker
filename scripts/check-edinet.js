// EDINETの大量保有報告書・変更報告書を読み、保有目的にTOB関連の語があれば Discord に通知する
// Cloudflare Worker が新しい書類を見つけると、このスクリプト（edinet-check.yml）を起動する
// 入力 DOCS: Workerからは JSON 配列 [{docID, filerName, docDescription, submitDateTime}]
//            手動テストでは「S100ZPQ5」や「S100AAAA,S100BBBB」のように docID を並べるだけでもよい
// 環境変数: EDINET_API_KEY, DISCORD_WEBHOOK, DRY_RUN=1 なら通知せずに結果を表示するだけ
const zlib = require('zlib');

const KEY = process.env.EDINET_API_KEY;
const HOOK = process.env.DISCORD_WEBHOOK;
const DRY = process.env.DRY_RUN === '1';
const KW = /公開買付|経営権|非公開化|完全子会社/;
const VIEW = 'https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?';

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
  const filer = (text.match(/氏名又は名称\s*(\S+)/) || [])[1] || '';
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
  const docs = parseInput(process.env.DOCS);
  console.log(`対象 ${docs.length}件`);
  let failed = 0;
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
  if (failed) { console.log(`取得できなかった書類 ${failed}件`); process.exitCode = 1; }
})().catch((e) => { console.error(e.message); process.exit(1); });
