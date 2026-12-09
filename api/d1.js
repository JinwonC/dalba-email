// Cloudflare D1(dalba-check 저장소가 쌓는 TikTok API 원본) 읽기 통로.
//  - 환경변수: DATA_API_URL (Worker 주소), DATA_API_KEY (읽기 키)
//  - Worker /data/query 에는 쓰기 동작(review_set 등)도 같은 키로 열려 있다 → 여기서는 읽기 동작만 허용한다.
//  - 이 주소 자체는 점검용이다. 원본 행이 그대로 나가므로 x-agent-token(AGENT_SAVE_TOKEN)이 있어야 응답한다.
//    GET /api/d1?op=datasets
//    GET /api/d1?op=api_rows&dataset=ads_gmv_campaign&from=2026-12-01&to=2026-12-07&limit=5
const READ_OPS = new Set(["meta", "products", "datasets", "api_rows", "daily", "videos", "creators", "product_perf", "video_daily", "posted"]);

// D1은 10초 안에 너무 많이 읽으면 "overloaded" 로 거절한다 → 동시에 5개까지만 보내고, 거절되면 잠깐 쉬었다 다시 (최대 3번)
let ACTIVE = 0; const WAIT = [];
const gate = async fn => { if (ACTIVE >= 5) await new Promise(r => WAIT.push(r)); ACTIVE++; try { return await fn(); } finally { ACTIVE--; const n = WAIT.shift(); if (n) n(); } };
async function d1(op, body = {}) {
  if (!READ_OPS.has(op)) throw new Error("허용하지 않는 동작: " + op);
  let err;
  for (let i = 0; i < 3; i++) {
    try { return await gate(() => d1Once(op, body)); }
    catch (e) { err = e; if (!/overloaded|D1 5\d\d|D1 429/.test(String(e.message))) throw e; await new Promise(r => setTimeout(r, 900 * (i + 1) + Math.random() * 400)); }
  }
  throw err;
}
async function d1Once(op, body) {
  const url = (process.env.DATA_API_URL || "https://dalba-tts-webhook.misojinwon.workers.dev").replace(/\/$/, "");
  const key = process.env.DATA_API_KEY;
  if (!key) throw new Error("DATA_API_KEY 환경변수가 없습니다");
  const r = await fetch(url + "/data/query", { method: "POST", headers: { "content-type": "application/json", "x-dash-key": key.trim() }, body: JSON.stringify({ market: "US", ...body, op }) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { throw new Error(`D1 응답 오류 ${r.status}: ${t.slice(0, 200)}`); }
  if (!r.ok || j.error) throw new Error(`D1 ${r.status}: ${j.error || ""} ${j.detail || ""}`.trim());
  return j;
}
// api_rows 를 끝까지 (한 번에 5000행)
async function d1Rows(dataset, from, to, extra = {}) {
  const out = []; let offset = 0;
  for (let i = 0; i < 40; i++) {
    const j = await d1("api_rows", { dataset, from, to, limit: 5000, offset, ...extra });
    out.push(...(j.rows || [])); if (j.next_offset == null) break; offset = j.next_offset;
  }
  return out;
}

module.exports = async (req, res) => {
  const tok = process.env.AGENT_SAVE_TOKEN;
  if (!tok || req.headers["x-agent-token"] !== tok) { res.status(401).json({ error: "x-agent-token이 맞지 않습니다" }); return; }
  try {
    const { op = "datasets", ...q } = req.query || {};
    if (op === "whoami") { let em = ""; try { em = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT || "{}").client_email || ""; } catch (e) {} res.status(200).json({ sheetsAccount: em }); return; } // 시트를 읽는 서비스 계정 주소 (비밀값 아님)
    if (q.limit) q.limit = Math.min(+q.limit || 5, 200); if (q.offset) q.offset = +q.offset || 0;
    res.status(200).json(await d1(String(op), q));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
};
module.exports.d1 = d1;
module.exports.d1Rows = d1Rows;
