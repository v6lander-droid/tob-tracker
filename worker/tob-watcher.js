// TOB速報ウォッチャー（Cloudflare Worker）
// 1分ごとに
//  ・東証TDnetの当日一覧1ページ目 → 新しいTOB関連開示を Discord に通知し、アプリ更新を起動
//  ・EDINETの当日提出書類 → 大量保有報告書・変更報告書の保有目的に「公開買付」「経営権」等があれば Discord に通知
// 平日8〜20時台は30分ごとにもActionsを起動し、株価・EDINETを確実に更新する。
// 必要な設定:
//   シークレット GH_TOKEN   … tob-tracker の Actions:Read and write / Contents:Read-only
//   シークレット DISCORD_WEBHOOK … 通知先チャンネルのウェブフックURL
//   シークレット EDINET_API_KEY  … EDINET API のキー
//   KVバインディング STATE   … 通知済みの記録用
//   Cron Triggers: * * * * *

const REPO = 'v6lander-droid/tob-tracker';
const WORKFLOW = 'fetch-tob.yml';
const APP_URL = 'https://v6lander-droid.github.io/tob-tracker/';
const TDNET = 'https://www.release.tdnet.info/inbs/';
const UA = 'Mozilla/5.0 (tob-tracker watcher; personal use; polling every 1min)';
const EDINET_API = 'https://api.edinet-fsa.go.jp/api/v2/';
const EDINET_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const EDINET_VIEW = 'https://disclosure2.edinet-fsa.go.jp/WZEK0040.aspx?';
const E_MAX = 3; // 1回に本文を読む件数の上限（残りは次の1分へ）
const E_KW = /公開買付|経営権|非公開化|完全子会社/;

// 「公開買付」のバイト列（UTF-8 / Shift_JIS どちらのページでも検出できるように）
const KEYS = [
  [0xe5, 0x85, 0xac, 0xe9, 0x96, 0x8b, 0xe8, 0xb2, 0xb7, 0xe4, 0xbb, 0x98],
  [0x8c, 0xf6, 0x8a, 0x4a, 0x94, 0x83, 0x95, 0x74],
];
const HREF = [...'href="'].map((c) => c.charCodeAt(0));

function jstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return { date: d.toISOString().slice(0, 10), h: d.getUTCHours(), m: d.getUTCMinutes(), dow: d.getUTCDay() };
}
function indexOfBytes(buf, pat, from) {
  outer: for (let i = from; i <= buf.length - pat.length; i++) {
    for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
}
function lastIndexOfBytes(buf, pat, before, limit) {
  outer: for (let i = Math.min(before, buf.length - pat.length); i >= Math.max(0, before - limit); i--) {
    for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
}
// 表題に「公開買付」を含む行のPDFファイル名を集める（文字コード変換なしで軽く判定）
function tobPdfIds(buf) {
  const ids = new Set();
  for (const key of KEYS) {
    let i = 0;
    while ((i = indexOfBytes(buf, key, i)) >= 0) {
      const h = lastIndexOfBytes(buf, HREF, i, 800);
      if (h >= 0) {
        let s = '';
        for (let k = h + HREF.length; k < h + HREF.length + 80 && buf[k] !== 0x22; k++) s += String.fromCharCode(buf[k]);
        if (/^[0-9A-Za-z_]+\.pdf$/.test(s)) ids.add(s);
      }
      i += key.length;
    }
  }
  return [...ids];
}
// 通知する行だけ、時刻・コード・会社名・表題を読み取る
function decode(buf) {
  const head = String.fromCharCode(...buf.slice(0, 3000));
  if (/charset=["']?(shift_jis|sjis|x-sjis|windows-31j|cp932)/i.test(head)) {
    try { return new TextDecoder('shift_jis').decode(buf); } catch (e) { return null; }
  }
  return new TextDecoder('utf-8').decode(buf);
}
const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/\s+/g, ' ').trim();
const cell = (row, cls) => (row.match(new RegExp(`<td[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)</td>`, 'i')) || [])[1] || '';
function rowInfo(text, id) {
  const fallback = { time: '', code: '', name: '', title: '' };
  if (!text) return fallback;
  const i = text.indexOf(id);
  if (i < 0) return fallback;
  const row = text.slice(text.lastIndexOf('<tr', i), text.indexOf('</tr>', i));
  const code5 = strip(cell(row, 'kjCode'));
  return { time: strip(cell(row, 'kjTime')), code: /^[0-9A-Z]{4}0?$/.test(code5) ? code5.slice(0, 4) : '', name: strip(cell(row, 'kjName')), title: strip(cell(row, 'kjTitle')) };
}
function kindOf(t) {
  if (/撤回/.test(t)) return '撤回';
  if (/^[（(]訂正[）)]|訂正届出書|訂正に関する/.test(t)) return '訂正';
  if (/結果/.test(t)) return '結果';
  if (/変更|引上げ|引き上げ|延長/.test(t)) return '条件変更';
  if (/意見表明|賛同|応募推奨/.test(t)) return '意見表明';
  if (/予定/.test(t)) return '予定';
  if (/開始|実施/.test(t)) return '開始';
  return 'TOB関連';
}

async function knownIds(env) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/contents/data/tdnet.json`, {
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'tob-watcher' },
  });
  if (res.status === 404) return new Set();
  if (!res.ok) throw new Error(`tdnet.json 取得失敗 HTTP ${res.status}`);
  const j = await res.json();
  return new Set((j.items || []).map((x) => x.id));
}
async function dispatch(env) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'tob-watcher' },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (res.status !== 204) throw new Error(`ワークフロー起動失敗 HTTP ${res.status}`);
}
async function discord(env, payload) {
  const res = await fetch(env.DISCORD_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'TOB速報', allowed_mentions: { parse: [] }, ...payload }),
  });
  if (!res.ok) throw new Error(`Discord送信失敗 HTTP ${res.status}`);
}
async function push(env, info, id) {
  const kind = info.title ? kindOf(info.title) : 'TOB関連';
  await discord(env, {
    content: `📈 TOB速報【${kind}】${info.code ? info.code + ' ' : ''}${info.name || ''}`,
    embeds: [{
      title: (info.title || 'TDnetに新しいTOB関連の開示が出ました').slice(0, 250),
      url: id ? TDNET + id : APP_URL,
      description: `${info.time ? info.time + ' 開示\n' : ''}[アプリを開く](${APP_URL})`,
      color: 0xf5a524,
    }],
  });
}

// ===== EDINET（大量保有報告書・変更報告書） =====
// 一覧全体はJSON解析せず、docTypeCode 350 の行だけを切り出して読む（処理を軽くするため）
function edinetList(text) {
  const out = [];
  const re = /"docTypeCode"\s*:\s*"350"/g;
  let m;
  while ((m = re.exec(text))) {
    const s = text.lastIndexOf('{', m.index), e = text.indexOf('}', m.index);
    if (s < 0 || e < 0) continue;
    try { out.push(JSON.parse(text.slice(s, e + 1))); } catch (err) { /* 読めない行は飛ばす */ }
  }
  return out;
}
// zipの中の PublicDoc/*.htm だけを取り出して文字列にする
async function unzipHtml(u8, names = []) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return '';
  const n = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const texts = [];
  for (let k = 0; k < n && p + 46 <= u8.length && dv.getUint32(p, true) === 0x02014b50; k++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    names.push(name);
    if (!/PublicDoc\/[^/]+\.x?html?$/i.test(name)) continue;
    const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    const data = u8.subarray(start, start + size);
    let raw;
    if (method === 0) raw = data;
    else if (method === 8) raw = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    else continue;
    texts.push(new TextDecoder('utf-8').decode(raw));
  }
  return texts.join('\n');
}
// 本文を読み、保有目的にTOB関連の語があれば {name, code, purpose} を返す（debug=true なら調査用の情報を返す）
async function edinetDoc(env, docID, debug = false) {
  const res = await fetch(`${EDINET_API}documents/${docID}?type=1&Subscription-Key=${env.EDINET_API_KEY}`, { headers: { 'User-Agent': EDINET_UA, Accept: '*/*', 'Accept-Language': 'ja' } });
  if (!debug && !res.ok && res.status !== 404) throw new Error(`EDINET本文 HTTP ${res.status}`);
  const u8 = new Uint8Array(await res.arrayBuffer());
  const isZip = u8[0] === 0x50 && u8[1] === 0x4b;
  if (!res.ok || !isZip) return debug ? { status: res.status, isZip, head: new TextDecoder().decode(u8.slice(0, 200)) } : null;
  const files = [];
  const text = strip(await unzipHtml(u8, files));
  // 「保有目的」の後ろから、次の見出しまでを切り出す（長文でも途中で切れないように）
  let hit = '', first = '';
  for (let i = text.indexOf('保有目的'); i >= 0; i = text.indexOf('保有目的', i + 4)) {
    let seg = text.slice(i + 4, i + 4000).replace(/^[】\s]+/, '');
    const end = seg.search(/【|（[３3]）|\([３3]\)|重要提案行為/);
    if (end >= 0) seg = seg.slice(0, end);
    seg = seg.trim();
    if (!first && seg) first = seg;
    if (E_KW.test(seg)) { hit = seg; break; }
  }
  const name = (text.match(/発行者の名称\s*(\S+)/) || [])[1] || '';
  const code = (text.match(/証券コード\s*([0-9A-Z]{4})/) || [])[1] || '';
  if (debug) return { files, textLength: text.length, name, code, 保有目的の数: (text.match(/保有目的/g) || []).length, 最初の保有目的: first.slice(0, 300), 判定: hit ? '通知対象' : '対象外' };
  if (!hit) return null;
  const k = hit.search(E_KW);
  const purpose = (k > 100 ? '…' : '') + hit.slice(Math.max(0, k - 100), k + 200) + (hit.length > k + 200 ? '…' : '');
  return { name, code, purpose };
}
async function pushEdinet(env, d, info) {
  await discord(env, {
    content: `🔎 EDINET【TOB検討の可能性】${info.code ? info.code + ' ' : ''}${info.name || ''}`,
    embeds: [{
      title: `${d.docDescription || '大量保有報告書'}（提出者: ${d.filerName || '不明'}）`.slice(0, 250),
      url: `${EDINET_VIEW}${d.docID},,`,
      description: `${(d.submitDateTime || '').slice(11, 16)} 提出\n保有目的: ${info.purpose}`.slice(0, 1000),
      color: 0x5865f2,
    }],
  });
}
async function checkEdinet(env, t, out, dryRun) {
  if (!env.EDINET_API_KEY) { out.edinet = 'EDINET_API_KEY 未設定'; return; }
  const res = await fetch(`${EDINET_API}documents.json?date=${t.date}&type=2&Subscription-Key=${env.EDINET_API_KEY}`, { headers: { 'User-Agent': UA } });
  const text = await res.text();
  if (!res.ok || !text.includes('"results"')) throw new Error(`EDINET一覧 HTTP ${res.status} ${text.slice(0, 80)}`);
  const key = 'eseq:' + t.date;
  const cursor = Number(await env.STATE.get(key)) || 0;
  const all = edinetList(text);
  const docs = all.filter((d) => d.seqNumber > cursor).sort((a, b) => a.seqNumber - b.seqNumber);
  const e = { 大量保有_本日: all.length, 未確認: docs.length, 通知: [] };
  out.edinet = e;
  if (dryRun || !docs.length) return;
  let last = cursor;
  try {
    for (const d of docs.slice(0, E_MAX)) {
      if (d.xbrlFlag === '1' && (d.withdrawalStatus || '0') === '0') {
        const info = await edinetDoc(env, d.docID);
        if (info) { await pushEdinet(env, d, info); e.通知.push(`${info.code} ${info.name} ← ${d.filerName}`); }
      }
      last = d.seqNumber;
    }
  } finally {
    if (last > cursor) await env.STATE.put(key, String(last), { expirationTtl: 259200 });
  }
}

async function check(env, { dryRun = false } = {}) {
  const t = jstNow();
  const out = { time: `${t.date} ${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')} JST`, action: 'なし' };
  if (t.dow < 1 || t.dow > 5 || t.h < 7) { out.note = '監視時間外（平日7時〜24時）'; return out; }

  // 0) EDINET（失敗してもTDnetの確認は続ける）
  try { await checkEdinet(env, t, out, dryRun); } catch (e) { out.edinetError = e.message; }

  // 1) TDnet当日一覧の1ページ目（新しい順）
  const res = await fetch(`${TDNET}I_list_001_${t.date.replace(/-/g, '')}.html`, { headers: { 'User-Agent': UA } });
  let buf = null; let found = [];
  if (res.ok) { buf = new Uint8Array(await res.arrayBuffer()); found = tobPdfIds(buf); }
  else if (res.status !== 404) out.tdnetError = `HTTP ${res.status}`;
  out.tdnetTob = found.length;

  let fresh = [];
  if (found.length) {
    const known = await knownIds(env);
    fresh = found.filter((id) => !known.has(id));
  }
  // 2) まだ通知していないものを Discord で通知
  const toNotify = [];
  for (const id of fresh) if (!(await env.STATE.get('n:' + id))) toNotify.push(id);
  out.new = toNotify;
  let reason = '';
  if (toNotify.length) {
    const text = decode(buf);
    for (const id of toNotify) {
      const info = rowInfo(text, id);
      if (/自己株式/.test(info.title)) { if (!dryRun) await env.STATE.put('n:' + id, '1', { expirationTtl: 259200 }); continue; }
      if (!dryRun) { await push(env, info, id); await env.STATE.put('n:' + id, '1', { expirationTtl: 259200 }); }
    }
    reason = `TDnet新着 ${toNotify.length}件`;
  } else if (fresh.length) {
    // 通知済みだがアプリ側にまだ載っていない → 5分以上たっていたら取り込みを再起動
    const last = Number(await env.STATE.get('lastDispatch')) || 0;
    if (Date.now() - last > 5 * 60 * 1000) reason = '取り込みの再試行';
  }
  // 3) 平日8〜20時台は30分ごとに定期更新（株価・EDINET）
  if (!reason && t.h >= 8 && t.h <= 20 && t.m % 30 === 0) reason = '30分ごとの定期更新';

  if (reason) {
    const verb = toNotify.length ? '通知・起動' : '起動';
    out.action = dryRun ? `${verb}予定（${reason}）※確認モードのため実行せず` : `${verb}（${reason}）`;
    if (!dryRun) { await dispatch(env); await env.STATE.put('lastDispatch', String(Date.now())); }
  }
  return out;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(check(env).then((r) => console.log(JSON.stringify(r))).catch((e) => console.error(e.message)));
  },
  // ブラウザでWorkerのURLを開くと、通知・起動はせずに現在の判定結果だけを表示（動作確認用）
  // URLの末尾に ?test=1 を付けると、Discordにテスト通知を1件送る
  // ?edoc=S100XXXX を付けると、そのEDINET書類の判定結果だけを表示（通知はしない）
  async fetch(request, env) {
    const json = (o, s = 200) => new Response(JSON.stringify(o, null, 1), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    try {
      if (new URL(request.url).searchParams.get('test') === '1') {
        if (await env.STATE.get('testSent')) return json({ note: 'テスト通知は10分に1回までです' });
        await push(env, { time: '', code: '', name: 'テスト', title: 'Discordの通知テストです。これが届けば設定は完了です。' }, '');
        await env.STATE.put('testSent', '1', { expirationTtl: 600 });
        return json({ note: 'テスト通知を送りました' });
      }
      const edoc = new URL(request.url).searchParams.get('edoc');
      if (edoc && /^S[0-9A-Z]{7}$/.test(edoc)) return json({ docID: edoc, 判定: (await edinetDoc(env, edoc, new URL(request.url).searchParams.get('debug') === '1')) || '該当なし' });
      return json(await check(env, { dryRun: true }));
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  },
};
