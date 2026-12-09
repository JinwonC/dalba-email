// 광고 시트에 조정 기록을 적는다 (사이트 → 시트). 맨 아래에 행을 추가만 하고 기존 행은 건드리지 않는다 ('다시 켬' 날짜 기입만 예외).
//  POST /api/sheet  { action: "boost" | "kill" | "react", date?, end?, budget?, items: [{cid, camp}], dry? }
//   - 암호 없이 받는다 (팀 결정 2026-12-09). 대신 이 사이트 화면에서 보낸 요청만 받는다(Origin 확인).
//   - date: 미국 서부(LA) 기준 날짜. 비우면 서버가 LA 기준 오늘을 넣는다.
//   - boost: 'Creative Boost' 탭에 조정일(A) · End Date(B) · 캠페인명(C) · 소재ID(D) · 일 예산(E)을 적는다. end·budget을 비우면 그 칸은 건드리지 않는다. 나머지는 시트 수식.
//   - kill : 'Kill' 탭에 조정 일자(A) · 캠페인명(B) · 소재 ID(C)만 적는다. 나머지 열은 시트 수식.
//   - react: 'Kill' 탭에서 그 소재의 가장 최근 행에 Reactivate 여부·일자 기입
//   - dry: true 면 어디에 무엇을 적을지만 계산해 돌려주고 실제로는 적지 않는다
//  서비스 계정(GOOGLE_SERVICE_ACCOUNT)이 광고 시트의 편집자여야 한다.
const { google } = require("googleapis");

const ADS = process.env.ADS_SHEET_ID || "1AhVPPUq6Npri72uhtFcOUVMBl1jA7nf2P0qDCDRRKfA";
const laToday = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Los_Angeles" }).format(new Date());
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const sl = s => String(s).replace(/-/g, "/"); // 시트의 날짜 표기 2026/10/16
const dkey = v => { const m = String(v || "").match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/); return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : ""; };
const isId = s => /^\d{15,20}$/.test(String(s || ""));
const colA1 = i => { let s = ""; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };

module.exports = async (req, res) => {
  try {
    if (req.method === "GET") { res.status(200).json({ ready: true, today: laToday() }); return; }
    if (req.method !== "POST") { res.status(405).json({ error: "POST만 받습니다" }); return; }
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const agent = process.env.AGENT_SAVE_TOKEN && req.headers["x-agent-token"] === process.env.AGENT_SAVE_TOKEN;
    // 이 사이트 화면에서 보낸 요청만 받는다 (다른 사이트·스크립트에서 바로 부르는 것을 막는 최소한의 확인)
    const host = String(req.headers.host || ""), from = String(req.headers.origin || req.headers.referer || "");
    let okFrom = false; try { okFrom = !!from && new URL(from).host === host; } catch (e) {}
    if (!okFrom && !(agent && b.dry)) { res.status(403).json({ error: "이 사이트 화면에서만 등록할 수 있습니다" }); return; }
    const action = String(b.action || ""), dry = !!b.dry, date = String(b.date || "") || laToday();
    if (!["boost", "kill", "react"].includes(action)) { res.status(400).json({ error: "action이 올바르지 않습니다" }); return; }
    if (!isDate(date)) { res.status(400).json({ error: "날짜(YYYY-MM-DD)가 필요합니다" }); return; }
    const end = String(b.end || ""), budget = b.budget === "" || b.budget == null ? null : Number(b.budget);
    if (action === "boost" && end && (!isDate(end) || end < date)) { res.status(400).json({ error: "End Date가 조정일보다 빠르거나 형식이 틀립니다" }); return; }
    if (action === "boost" && budget != null && !(budget > 0 && budget < 1e6)) { res.status(400).json({ error: "일 예산이 올바르지 않습니다" }); return; }
    const items = (Array.isArray(b.items) ? b.items : []).filter(x => x && isId(x.cid)).slice(0, 200);
    if (!items.length) { res.status(400).json({ error: "소재가 없습니다" }); return; }

    const auth = new google.auth.GoogleAuth({ credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT), scopes: ["https://www.googleapis.com/auth/spreadsheets"] });
    const sheets = google.sheets({ version: "v4", auth });
    const meta = await sheets.spreadsheets.get({ spreadsheetId: ADS, fields: "sheets.properties(sheetId,title,gridProperties.rowCount)" });
    const want = action === "boost" ? "creativeboost" : "kill";
    const tab = (meta.data.sheets || []).map(s => s.properties).find(p => p.title.replace(/\s/g, "").toLowerCase() === want);
    if (!tab) { res.status(500).json({ error: `시트에서 ${action === "boost" ? "Creative Boost" : "Kill"} 탭을 찾지 못했습니다` }); return; }
    const T = `'${tab.title}'`;
    const cur = (await sheets.spreadsheets.values.get({ spreadsheetId: ADS, range: `${T}!A1:Z` })).data.values || [];
    // 머리말 줄(2번째 줄)에서 열 위치를 찾는다. 열이 추가돼도 따라가게.
    const H = (cur[1] || []).map(x => String(x || "").replace(/\s/g, ""));
    const col = (...names) => { for (const n of names) { const i = H.findIndex(x => x.includes(n)); if (i >= 0) return i; } return -1; };
    const cId = col("소재ID");
    if (cId < 0) { res.status(500).json({ error: "머리말에서 '소재 ID' 열을 찾지 못했습니다" }); return; }
    let last = 2; for (let i = 2; i < cur.length; i++) if (String((cur[i] || [])[cId] || "").trim() || String((cur[i] || [])[0] || "").trim()) last = i + 1; // 마지막으로 채워진 줄 (1부터 센 줄 번호)

    if (action === "react") {
      const cY = col("Reactivate여부"), cD = col("Reactivate일자");
      if (cY < 0 || cD < 0) { res.status(500).json({ error: "Kill 탭에서 Reactivate 여부·일자 열을 찾지 못했습니다" }); return; }
      const data = [], done = [], missing = [];
      for (const it of items) {
        let row = -1, best = ""; for (let i = 2; i < cur.length; i++) if (String((cur[i] || [])[cId] || "").trim() === it.cid) { const k = dkey(cur[i][0]); if (k >= best) { best = k; row = i + 1; } }
        if (row < 0) { missing.push(it.cid); continue; }
        data.push({ range: `${T}!${colA1(cY)}${row}:${colA1(cD)}${row}`, values: [["Y", sl(date)]] }); done.push({ cid: it.cid, row });
      }
      if (!dry && data.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: ADS, requestBody: { valueInputOption: "USER_ENTERED", data } });
      res.status(200).json({ ok: true, dry, tab: tab.title, updated: done, missing }); return;
    }

    // 같은 날짜·같은 소재가 이미 적혀 있으면 건너뛴다
    const seen = new Set(cur.slice(2).map(r => dkey((r || [])[0]) + "|" + String((r || [])[cId] || "").trim()));
    const rows = [], skipped = [];
    for (const it of items) {
      if (seen.has(date + "|" + it.cid)) { skipped.push(it.cid); continue; }
      seen.add(date + "|" + it.cid);
      const camp = String(it.camp || "").trim().slice(0, 80), id = "'" + it.cid; // 19자리 ID는 글자로 넣어야 뒷자리가 안 깨진다
      rows.push(action === "boost" ? [sl(date), end ? sl(end) : null, camp, id, budget] : [sl(date), camp, id]);
    }
    const first = last + 1, endRow = last + rows.length;
    if (!dry && rows.length) {
      const have = (tab.gridProperties || {}).rowCount || 0;
      if (endRow > have) await sheets.spreadsheets.batchUpdate({ spreadsheetId: ADS, requestBody: { requests: [{ appendDimension: { sheetId: tab.sheetId, dimension: "ROWS", length: endRow - have + 50 } }] } });
      // Creative Boost: A:E (조정일·End Date·캠페인명·소재ID·일 예산; null인 칸은 건드리지 않는다). Kill: A:C
      const data = [{ range: `${T}!A${first}:${action === "boost" ? "E" : "C"}${endRow}`, values: rows }];
      await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: ADS, requestBody: { valueInputOption: "USER_ENTERED", data } });
    }
    res.status(200).json({ ok: true, dry, tab: tab.title, added: rows.length, skipped, firstRow: rows.length ? first : null, lastRow: rows.length ? endRow : null, preview: rows.slice(0, 3) });
  } catch (e) {
    const msg = String((e && e.message) || e);
    res.status(500).json({ error: /permission|PERMISSION_DENIED|does not have/i.test(msg) ? "시트에 쓸 권한이 없습니다. 서비스 계정이 광고 시트의 편집자인지 확인해 주세요." : msg });
  }
};
