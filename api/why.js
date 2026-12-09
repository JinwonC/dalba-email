// Vercel Serverless Function — 배포 경로: /api/why
// 매출/광고 분석기(why.html) 데이터 API.
// 원본 '2026 US 틱톡샵 매출/지표' 시트와 '틱톡샵 광고 대시보드(RAW)' 시트를 직접 읽어
// 기준 기간(A)과 비교 기간(B)의 채널·제품·광고 소재·브랜드 라이브·AF 라이브 데이터를 집계해 JSON으로 반환한다.
//
// 사용:
//   GET /api/why?a=2026-11-09                       → 11/09 vs 전날
//   GET /api/why?a=2026-11-01&a2=2026-11-10         → 11/01~10 vs 직전 같은 길이(10/22~31)
//   GET /api/why?a=...&a2=...&b=...&b2=...          → 비교 기간 직접 지정
//
// 환경변수: GOOGLE_SERVICE_ACCOUNT, ADS_SHEET_ID, (선택) US_MAIN_SHEET_ID
// 응답은 기간별 합계·집계값만 담는다(주문 단위 원자료는 반환하지 않음).

const MAIN_DEFAULT = "15dP91bH_skc7ZzcJ3ehH9H4IKCzSxcfuOcREr3OaL0o";
const DAY = 86400000;
const MEM = globalThis.__whyCache || (globalThis.__whyCache = {});

function num(v) {
  if (v == null) return 0;
  const s = String(v).replace(/[,%$\s]/g, "");
  if (s === "" || s === "-") return 0;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}
function dkey(v) {
  const m = String(v || "").match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${String(+m[2]).padStart(2, "0")}-${String(+m[3]).padStart(2, "0")}`;
}
const toTs = k => Date.parse(k + "T00:00:00Z");
const fromTs = t => new Date(t).toISOString().slice(0, 10);
const addDays = (k, n) => fromTs(toTs(k) + n * DAY);
const mins = s => { const m = String(s || "").match(/(?:(\d+)h)?\s*(?:(\d+)m)?/); return m ? (+m[1] || 0) * 60 + (+m[2] || 0) : 0; };
const norm = s => String(s == null ? "" : s).toLowerCase().replace(/\s+/g, "");
const r2 = x => Math.round(x * 100) / 100;
// 틱톡 영상 ID 상위 32비트 = 생성 시각(초) → 미국 서부 날짜
const postDate = cid => { try { return fromTs(Number(BigInt(cid) >> 32n) * 1000 - 8 * 3600000); } catch (e) { return null; } };

function colIndex(header, name, nth) {
  let seen = 0;
  for (let i = 0; i < header.length; i++) if (norm(header[i]) === norm(name)) { if (seen === (nth || 0)) return i; seen++; }
  return -1;
}
// 날짜 열 값으로 기간 안 행 번호(1-based) 범위 찾기
function rowSpan(colVals, offset, from, to, pick) {
  let lo = -1, hi = -1;
  colVals.forEach((r, i) => {
    const k = dkey(pick ? pick(r) : r[0]);
    if (k && k >= from && k <= to) { const row = offset + i; if (lo < 0 || row < lo) lo = row; if (row > hi) hi = row; }
  });
  return lo < 0 ? null : [lo, hi];
}

module.exports = async (req, res) => {
  try {
    const q = req.query || {};
    const a = dkey(q.a); if (!a) { res.status(400).json({ error: "a=YYYY-MM-DD 가 필요합니다." }); return; }
    const a2 = dkey(q.a2) || a;
    const len = Math.round((toTs(a2) - toTs(a)) / DAY) + 1;
    const b = dkey(q.b) || addDays(a, -len);
    const b2 = dkey(q.b2) || (dkey(q.b) ? b : addDays(a, -1));
    const lo = b < a ? b : a, hi = b2 > a2 ? b2 : a2;
    const per = k => (k >= a && k <= a2 ? "a" : (k >= b && k <= b2 ? "b" : null));
    // 그래프용 추이 창: 스토어·광고 30일, 소재·크리에이터 14일 (기준 기간 끝 기준)
    const t30 = addDays(a2, -29), t14 = addDays(a2, -13);
    const lo30 = t30 < lo ? t30 : lo, lo14 = t14 < lo ? t14 : lo;
    const tDates = []; for (let k = t30; k <= a2; k = addDays(k, 1)) tDates.push(k);
    const sDates = tDates.slice(-14);
    const days = { a: len, b: Math.round((toTs(b2) - toTs(b)) / DAY) + 1 };

    const ck = [a, a2, b, b2].join("|");
    if (q.fresh !== "1" && MEM[ck] && Date.now() - MEM[ck].ts < 600000) { send(res, MEM[ck].val); return; }

    const { google } = require("googleapis");
    if (!process.env.GOOGLE_SERVICE_ACCOUNT) throw new Error("GOOGLE_SERVICE_ACCOUNT 환경변수가 필요합니다.");
    const auth = new google.auth.GoogleAuth({ credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT), scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"] });
    const sheets = google.sheets({ version: "v4", auth });
    const MAIN = process.env.US_MAIN_SHEET_ID || MAIN_DEFAULT, ADS = process.env.ADS_SHEET_ID;
    if (!ADS) throw new Error("ADS_SHEET_ID 환경변수가 필요합니다.");

    // 1) 탭 목록·행 수
    const [mm, am] = await Promise.all([
      sheets.spreadsheets.get({ spreadsheetId: MAIN, fields: "sheets.properties(title,gridProperties.rowCount)" }),
      sheets.spreadsheets.get({ spreadsheetId: ADS, fields: "sheets.properties(title,gridProperties.rowCount)" })
    ]);
    const tabs = (meta, test) => (meta.data.sheets || []).map(s => s.properties).find(p => test(p.title.replace(/\s/g, "")));
    const T = {
      prod: tabs(mm, t => t.includes("제품별유입매출RAW")),
      blive: tabs(mm, t => t.includes("브랜드라이브RAW")),
      alive: tabs(mm, t => t.includes("AFLIVERAW")),
      ord: tabs(mm, t => t.includes("주문별AF매출RAW")),
      cre: tabs(am, t => t === "소재별광고성과" || t === "광고소재성과"),
      camp: tabs(am, t => t === "캠페인광고성과"),
      pid: tabs(am, t => t.toUpperCase().startsWith("PID매칭")), // 탭 이름 뒤에 "(수동)" 같은 말이 붙어도 찾는다
      troi: tabs(am, t => t.includes("TROI") || (t.includes("타겟") && t.includes("ROI"))),
      boost: tabs(am, t => t.toLowerCase() === "creativeboost"),
      kill: tabs(am, t => t.toLowerCase() === "kill")
    };
    for (const k of ["prod", "blive", "ord", "cre", "camp"]) if (!T[k]) throw new Error(`필요한 탭을 찾지 못했습니다: ${k}`);
    const q1 = (p, r) => `'${p.title}'!${r}`;

    // 2) 날짜 열만 먼저 읽어 기간 행 범위를 찾음 (큰 탭은 최근 행만)
    const creTail = Math.max(2, ((T.cre.gridProperties || {}).rowCount || 150000) - 150000);
    // 광고(캠페인·소재)는 Cloudflare D1(TikTok API 원본)에서 먼저 읽는다. 실패하거나 기간이 모자라면 아래에서 시트로 돌아간다.
    const d1P = q.ads === "sheet" || !process.env.DATA_API_KEY ? Promise.resolve(null) : adsFromD1(lo30, lo14, hi).catch(e => ({ error: String(e.message || e) }));
    // 기준은 TikTok API(D1) 값이다 (팀 결정 2026-12-09). 매출·채널·제휴 주문은 D1, API에 없는 라이브 세부 지표만 시트에서 읽는다.
    const ordP = q.sales === "sheet" || !process.env.DATA_API_KEY ? Promise.resolve(null)
      : Promise.race([ordersFromD1(lo30, hi), new Promise((_, rj) => setTimeout(() => rj(new Error("D1 제휴 주문 응답 지연")), 20000))]).catch(e => ({ error: String(e.message || e) }));
    const salesP = q.sales === "sheet" || !process.env.DATA_API_KEY ? Promise.resolve(null) : salesFromD1(lo30, hi).catch(e => ({ error: String(e.message || e) }));
    const liveP = q.live === "sheet" || q.sales === "sheet" || !process.env.DATA_API_KEY ? Promise.resolve(null) : liveFromD1(lo30, hi).catch(e => ({ error: String(e.message || e) }));
    const [mainCols, adsCols] = await Promise.all([
      sheets.spreadsheets.values.batchGet({ spreadsheetId: MAIN, ranges: [
        q1(T.prod, "A1:A"), q1(T.blive, "A1:BH"), T.alive ? q1(T.alive, "E1:E") : q1(T.prod, "A1:A1"), q1(T.ord, "A1:A"), q1(T.ord, "M1:O")] }),
      sheets.spreadsheets.values.batchGet({ spreadsheetId: ADS, ranges: [
        q1(T.cre, `A${creTail}:A`), q1(T.camp, "A1:G"), T.pid ? q1(T.pid, "A1:C") : q1(T.camp, "A1:A1"), T.troi ? q1(T.troi, "A1:E") : q1(T.camp, "A1:A1"), q1(T.cre, "A1:W1"), T.boost ? q1(T.boost, "A3:E") : q1(T.camp, "A1:A1"), T.kill ? q1(T.kill, "A2:Z") : q1(T.camp, "A1:A1")] })
    ]);
    const mv = i => (mainCols.data.valueRanges[i] && mainCols.data.valueRanges[i].values) || [];
    const av = i => (adsCols.data.valueRanges[i] && adsCols.data.valueRanges[i].values) || [];
    const prodSpan = rowSpan(mv(0), 1, lo, hi);
    const trendSpan = rowSpan(mv(0), 1, lo30, hi);
    const aliveSpan = T.alive ? rowSpan(mv(2), 1, lo14, hi) : null;
    const ordSpan = rowSpan(mv(3), 1, lo30, hi);
    const creSpan = rowSpan(av(0), creTail, lo14, hi);
    // D1을 쓸 조건: 오류 없음 · 보려는 기간의 첫날부터 있음 · 시트에 있는 마지막 날짜까지 D1에도 있음
    const d1 = await d1P;
    const maxIn = (rows, col) => { let m = ""; for (const r of rows) { const k = dkey(r[col]); if (k && k >= lo14 && k <= hi && k > m) m = k; } return m; };
    const sheetCampMax = maxIn(av(1).slice(1), 0), sheetCreMax = maxIn(av(0), 0);
    const useD1 = !!(d1 && !d1.error && d1.campFirst && d1.campFirst <= lo30 && d1.itemFirst && d1.itemFirst <= lo14 && d1.campMax >= sheetCampMax && d1.itemMax >= sheetCreMax);
    const adsWhy = !d1 ? (q.ads === "sheet" ? "요청" : "DATA_API_KEY 없음") : d1.error ? d1.error : useD1 ? "" : `D1 범위 부족 (캠페인 ${d1.campFirst}~${d1.campMax}, 소재 ${d1.itemFirst}~${d1.itemMax})`;
    const avail = { prod: !!prodSpan, alive: !!aliveSpan, orders: !!ordSpan, creatives: useD1 ? d1.item.length > 0 : !!creSpan };

    // 3) 기간 행 본문 읽기
    const mr = [q1(T.prod, "A1:FV1")];
    if (prodSpan) mr.push(q1(T.prod, `A${prodSpan[0]}:FV${prodSpan[1]}`));
    const rangesMain = { prodH: 0, prod: prodSpan ? 1 : -1 };
    if (aliveSpan) { rangesMain.aliveH = mr.push(q1(T.alive, "A1:AI1")) - 1; rangesMain.alive = mr.push(q1(T.alive, `A${aliveSpan[0]}:AI${aliveSpan[1]}`)) - 1; }
    if (ordSpan) { rangesMain.ord = mr.push(q1(T.ord, `A${ordSpan[0]}:O${ordSpan[1]}`)) - 1; }
    if (trendSpan) { rangesMain.trend = mr.push(q1(T.prod, `A${trendSpan[0]}:AH${trendSpan[1]}`)) - 1; }
    const [mb, ab] = await Promise.all([
      sheets.spreadsheets.values.batchGet({ spreadsheetId: MAIN, ranges: mr }),
      creSpan && !useD1 ? sheets.spreadsheets.values.batchGet({ spreadsheetId: ADS, ranges: [q1(T.cre, `A${creSpan[0]}:N${creSpan[1]}`)] }) : Promise.resolve(null)
    ]);
    const mbv = i => (i >= 0 && mb.data.valueRanges[i] && mb.data.valueRanges[i].values) || [];

    // ── 제품×채널
    const PH = mbv(0)[0] || [];
    const C = {
      name: colIndex(PH, "Product Name"), id: colIndex(PH, "Product ID"), gmv: colIndex(PH, "GMV"),
      sl: colIndex(PH, "Seller LIVE-attributed GMV"), sv: colIndex(PH, "Seller video-attributed GMV"),
      cl: colIndex(PH, "Creator LIVE-attributed GMV"), cv: colIndex(PH, "Creator video-attributed GMV"),
      pc: colIndex(PH, "Seller product card GMV"), orders: colIndex(PH, "Orders"), items: colIndex(PH, "Items sold"),
      imp: colIndex(PH, "Product impressions"), clk: colIndex(PH, "Product clicks"), uclk: colIndex(PH, "Unique clicks"),
      slItems: colIndex(PH, "Attributed items sold")
    };
    // 셀러(브랜드) 라이브 블록: 첫 번째 'Attributed GMV' 이후의 제품 지표
    const b0 = colIndex(PH, "Attributed GMV");
    const after = name => { if (b0 < 0) return -1; for (let i = b0; i < PH.length; i++) if (norm(PH[i]) === norm(name)) return i; return -1; };
    const SLB = { gmv: b0, orders: after("Attributed orders"), items: after("Attributed items sold"), imp: after("Product impressions"), clk: after("Product clicks"), atc: after("Add-to-cart count"), uclk: after("Unique clicks") };
    const zl = () => ({ gmv: 0, orders: 0, items: 0, imp: 0, clk: 0, atc: 0, uclk: 0 });
    const prods = {}, store = { a: z(), b: z() }, daily = {};
    function z() { return { gmv: 0, sl: 0, sv: 0, cl: 0, cv: 0, pc: 0, orders: 0, items: 0, imp: 0, uimp: 0, clk: 0, uclk: 0, atc: 0 }; }
    // D1 매출: 날짜별·제품별 최종 값 (d1Day). 시트 추이 행(30일)은 셀러 채널 구분의 참고값으로만 쓴다
    const sales = await salesP, trendRows = mbv(rangesMain.trend === undefined ? -1 : rangesMain.trend);
    const hintOK = [C.id, C.gmv, C.sl, C.sv, C.pc].every(i => i >= 0 && i < 34), hint = {}, sheetName = {};
    if (hintOK) for (const r of trendRows) { const k = dkey(r[0]), id = String(r[C.id] || "").trim(); if (!k || !id) continue;
      (hint[k] = hint[k] || {})[id] = { gmv: num(r[C.gmv]), sl: num(r[C.sl]), sv: num(r[C.sv]), pc: num(r[C.pc]) }; if (C.name >= 0 && C.name < 34 && r[C.name]) sheetName[id] = String(r[C.name]); }
    const useS = !!(sales && !sales.error && Object.keys(sales.pd).length);
    // D1에 있는 날짜는 전부 D1 값으로 넣는다 (d1Day). 시트 값은 D1에 없는 날짜에만 쓴다.
    const d1Day = useS ? splitSales(sales, {}) : {};
    const estDates = Object.keys(d1Day).filter(k => !d1Day[k]._real && per(k)).sort(); // 유입별 실제 값이 없어 제품별 셀러 채널을 추정한 날
    // 시트의 그 날 합계가 D1과 맞는지 (0.5% 이내). 맞는 날만 시트의 브랜드 라이브 제품 지표(주문·노출 등)를 붙인다.
    const sheetOK = {}; for (const k in d1Day) { let d = 0, h = 0; for (const id in d1Day[k]) d += d1Day[k][id].gmv; for (const id in hint[k] || {}) h += hint[k][id].gmv; sheetOK[k] = !!hint[k] && Math.abs(h - d) <= d * 0.005 + 1; }
    const afOf = () => null;
    const sheetDates = [...new Set(mbv(rangesMain.prod).map(r => dkey(r[0])).filter(k => k && per(k) && !d1Day[k]))].sort();
    const salesWhy = !sales ? (q.sales === "sheet" ? "요청" : "DATA_API_KEY 없음") : sales.error ? sales.error : useS ? "" : "D1에 그 기간 매출이 없음";
    for (const r of mbv(rangesMain.prod)) {
      const k = dkey(r[0]); const p = k && per(k); if (!p) continue;
      const id = String(r[C.id] || "").trim(); if (!id) continue;
      if (d1Day[k]) { // 매출은 아래에서 D1 값으로 넣는다. 브랜드 라이브 제품 지표만 시트에서 (시트가 맞는 날)
        if (sheetOK[k] && d1Day[k][id] && !d1Day[k]._real) { const e = prods[id] || (prods[id] = { id, name: String(r[C.name] || ""), a: z(), b: z(), live: { a: zl(), b: zl() } });
          for (const f in SLB) if (f !== "gmv" && SLB[f] >= 0) e.live[p][f] += num(r[SLB[f]]); }
        continue;
      }
      const e = prods[id] || (prods[id] = { id, name: String(r[C.name] || ""), a: z(), b: z(), live: { a: zl(), b: zl() } });
      for (const f in SLB) if (SLB[f] >= 0) e.live[p][f] += num(r[SLB[f]]);
      const dd = daily[k] || (daily[k] = { gmv: 0, sl: 0, cl: 0, cv: 0, sv: 0, pc: 0 });
      for (const f of Object.keys(e.a)) { const o = afOf(k, id, f), v = o != null ? o : (C[f] >= 0 ? num(r[C[f]]) : 0); e[p][f] += v; store[p][f] += v; if (f in dd) dd[f] += v; }
    }

    const storeTr = { a: {}, b: {} };
    for (const k in d1Day) { const p = per(k); if (!p) continue;
      for (const id in d1Day[k]) { const v = d1Day[k][id];
        const e = prods[id] || (prods[id] = { id, name: sheetName[id] || sales.names[id] || id, a: z(), b: z(), live: { a: zl(), b: zl() } });
        if (!e.name || e.name === id) e.name = sheetName[id] || sales.names[id] || id;
        const dd = daily[k] || (daily[k] = { gmv: 0, sl: 0, cl: 0, cv: 0, sv: 0, pc: 0 });
        for (const f of Object.keys(e.a)) { const x = +v[f] || 0; e[p][f] += x; store[p][f] += x; if (f in dd) dd[f] += x; }
        e.live[p].gmv += v.sl || 0; if (v.lv) for (const f in v.lv) e.live[p][f] += v.lv[f]; // 브랜드 라이브 제품 지표도 API 값
        // 노출·방문이 어느 채널에서 나왔는지 (라이브 · 영상 · 상품카드)
        if (v.tr) { e.tr = e.tr || { a: {}, b: {} }; for (const c in v.tr) { const t = e.tr[p][c] = e.tr[p][c] || { imp: 0, uv: 0, cust: 0 }, u = storeTr[p][c] = storeTr[p][c] || { imp: 0, uv: 0, cust: 0 }; t.imp += v.tr[c][0]; t.uv += v.tr[c][1]; t.cust += v.tr[c][2] || 0; u.imp += v.tr[c][0]; u.uv += v.tr[c][1]; u.cust += v.tr[c][2] || 0; } }
      }
    } // 매장 방문 = 제품별 unique click 합 (팀 결정 2026-12-09. 시트와 같은 기준)

    // ── 30일 추이 (스토어·채널)
    const ti = Object.fromEntries(tDates.map((k, i) => [k, i]));
    const zeros = () => tDates.map(() => 0);
    const trend = { dates: tDates, gmv: zeros(), sl: zeros(), cl: zeros(), cv: zeros(), pc: zeros(), sv: zeros(), orders: zeros(), uclk: zeros(), imp: zeros(), adSpend: zeros(), adLive: zeros(), adGmv: zeros() };
    for (const r of trendRows) {
      const k = dkey(r[0]); const i = ti[k]; if (i === undefined || d1Day[k] || !String(r[C.id] || "").trim()) continue;
      const id = String(r[C.id] || "").trim();
      for (const f of ["gmv", "sl", "cl", "cv", "pc", "sv", "orders", "uclk", "imp"]) { const o = afOf(k, id, f); if (o != null) trend[f][i] += o; else if (C[f] >= 0) trend[f][i] += num(r[C[f]]); }
    }
    for (const k in d1Day) { const i = ti[k]; if (i === undefined) continue;
      for (const id in d1Day[k]) { const v = d1Day[k][id]; for (const f of ["gmv", "sl", "cl", "cv", "pc", "sv", "orders", "uclk", "imp"]) trend[f][i] += v[f] || 0; } }

    // ── 광고: 캠페인(상품/라이브 광고비) + PID 매칭 + TROI
    // 시트 캠페인 탭의 PRODUCT ID 열은 D1에 없다 → 시트에서 캠페인ID별로 모아 두고 D1 행에 붙인다
    const sheetCamp = av(1), sH = sheetCamp[0] || [], sPid = colIndex(sH, "PRODUCT ID"), sCid = colIndex(sH, "캠페인ID"), campPidSheet = {};
    if (useD1 && sPid >= 0 && sCid >= 0) for (const r of sheetCamp.slice(1)) { const v = String(r[sPid] || "").trim(); if (v) campPidSheet[String(r[sCid] || "").trim()] = v; }
    const campRows = useD1 ? [D1_CAMP_H, ...d1.camp.map(x => [x["날짜"], x["캠페인ID"], x["지출금액"], x["주문수"], x["총매출(GMV)"], x["ROI"], campPidSheet[String(x["캠페인ID"] || "").trim()] || ""])] : sheetCamp, cH = campRows[0] || [];
    const cc = { date: 0, cid: colIndex(cH, "캠페인ID"), spend: colIndex(cH, "지출금액"), orders: colIndex(cH, "주문수"), gmv: colIndex(cH, "총매출(GMV)"), pid: colIndex(cH, "PRODUCT ID") };
    const pidOfCamp = {};
    for (const r of av(2).slice(1)) if (r[1] && r[2]) pidOfCamp[String(r[1]).trim()] = String(r[2]).trim();
    // PID 매칭 탭의 캠페인 ID가 '1.8678E+15'처럼 줄여 적힌 칸이 있다 → 전체 숫자 ID로 물어도 찾게 하고, 그래도 없으면 캠페인명으로 찾는다
    const pidSci = [], pidOfName = {};
    for (const r of av(2).slice(1)) { if (!r[2]) continue; const id = String(r[1] || "").trim(), m = id.match(/^(\d)\.(\d+)E\+(\d+)$/i);
      if (m) pidSci.push({ k: id.toLowerCase(), n: m[2].length, pid: String(r[2]).trim() });
      const nm = String(r[0] || "").replace(/\s/g, ""); if (nm && !pidOfName[nm]) pidOfName[nm] = String(r[2]).trim(); }
    const campPid = (id, name) => { id = String(id || "").trim(); if (pidOfCamp[id]) return pidOfCamp[id];
      if (/^\d{10,}$/.test(id)) { const hit = pidSci.filter(s => Number(id).toExponential(s.n) === s.k); if (hit.length === 1) return hit[0].pid; }
      return pidOfName[String(name || "").replace(/\s/g, "")] || ""; };
    const ads = { a: { spend: 0, gmv: 0, liveSpend: 0, prodSpend: 0 }, b: { spend: 0, gmv: 0, liveSpend: 0, prodSpend: 0 } }, adByPid = {};
    for (const r of campRows.slice(1)) {
      const k = dkey(r[cc.date]); if (!k) continue;
      const sp = num(r[cc.spend]), gm = num(r[cc.gmv]);
      const pid = String(r[cc.pid] || "").trim() || campPid(r[cc.cid]) || "";
      const ii = ti[k]; if (ii !== undefined) { trend.adSpend[ii] += sp; trend.adGmv[ii] += gm; if (!pid) trend.adLive[ii] += sp; }
      const p = per(k); if (!p) continue;
      ads[p].spend += sp; ads[p].gmv += gm; if (pid) ads[p].prodSpend += sp; else ads[p].liveSpend += sp;
      if (pid) { const e = adByPid[pid] || (adByPid[pid] = { a: { spend: 0, gmv: 0 }, b: { spend: 0, gmv: 0 } }); e[p].spend += sp; e[p].gmv += gm; }
    }
    const troi = []; let lastDate = null;
    for (const r of av(3).slice(1)) {
      const d = dkey(r[0]) || lastDate; lastDate = d; if (!d || !r[1]) continue;
      if (d >= addDays(lo, -14) && d <= hi) troi.push({ date: d, product: r[1], from: num(r[3]), to: num(r[4]) });
    }

    // ── 주문별 AF: 영상 ID → 크리에이터(전체 탭), 기간 내 영상·라이브 매출
    // D1 제휴 주문을 시트 '주문별 AF 매출 RAW' 행과 같은 칸 배치로 만든다 (0 날짜, 2 제품ID, 5 판매가 합, 6 결제액, 8 수량, 12 핸들, 13 콘텐츠 유형, 14 콘텐츠 ID)
    const ord = await ordP, useO = !!(ord && !ord.error && ord.rows.length), ordWhy = !ord ? (q.sales === "sheet" ? "요청" : "DATA_API_KEY 없음") : ord.error ? ord.error : useO ? "" : "D1에 그 기간 제휴 주문이 없음";
    const ordMin = useO ? ord.rows.reduce((m, r) => (r[0] < m ? r[0] : m), "9999") : "9999";
    const ordRows = useO ? mbv(rangesMain.ord).filter(r => { const k = dkey(r[0]); return k && k < ordMin; }).concat(ord.rows) : mbv(rangesMain.ord);
    // 전체 이력(첫 매출 판정·영상→크리에이터): 시트 전체 열 + D1 행. 같은 행 번호끼리 짝이 되게 길이를 맞춘다
    const hLen = Math.max(mv(3).length, mv(4).length), histDates = [], histMeta = [];
    for (let i = 0; i < hLen; i++) { histDates.push(mv(3)[i] || []); histMeta.push(mv(4)[i] || []); }
    if (useO) for (const r of ord.rows) { histDates.push([r[0]]); histMeta.push([r[12], r[13], r[14]]); }
    const creatorOf = {};
    for (const r of histMeta.slice(1)) { const cid = String(r[2] || "").trim(); if (cid && r[0]) creatorOf[cid] = String(r[0]).trim(); }
    const vidRev = {}, liveCP = { a: {}, b: {} }, price = { a: {}, b: {} };
    const TC = {};
    for (const r of ordRows) {
      const k = dkey(r[0]); if (!k) continue;
      const type = String(r[13] || ""), pay = num(r[6]), qty = num(r[8]) || 1, cid = String(r[14] || "").trim(), h = String(r[12] || "").trim().toLowerCase(), pid = String(r[2] || "").trim();
      const ii = ti[k];
      if (ii !== undefined && h) {
        const t = TC[h] || (TC[h] = { h, gmv: 0, video: 0, live: 0, other: 0, spark: tDates.map(() => 0), vids: {}, prods: {}, lastSale: k, pa: 0, na: 0, la: 0, va: {}, pra: {}, vpid: {} });
        t.gmv += pay; t.spark[ii] += pay; if (k > t.lastSale) t.lastSale = k;
        if (/live/i.test(type)) t.live += pay; else if (/video/i.test(type)) t.video += pay; else t.other += pay;
        if (cid && /video/i.test(type)) t.vids[cid] = (t.vids[cid] || 0) + pay;
        t.prods[pid] = (t.prods[pid] || 0) + pay;
        if (cid && pid && !t.vpid[cid]) t.vpid[cid] = pid;
        // 기준 기간(A)의 크리에이터별 매출·영상·제품 (첫 매출 보기용)
        if (per(k) === "a") { t.pa += pay; t.na++; t.pra[pid] = (t.pra[pid] || 0) + pay; if (/live/i.test(type)) t.la += pay; else if (cid && /video/i.test(type)) t.va[cid] = (t.va[cid] || 0) + pay; }
      }
      const p = per(k); if (!p) continue;
      // 가격: 주문 줄의 Price(판매가, 수량 합계 기준) → 개당 판매가 분포
      const pr = num(r[5]);
      if (pid && pr > 0) { const e = price[p][pid] || (price[p][pid] = { sum: 0, qty: 0, pts: {} }); e.sum += pr; e.qty += qty; const u = (pr / qty).toFixed(2); e.pts[u] = (e.pts[u] || 0) + qty; }
      if (/live/i.test(type)) {
        const m = liveCP[p][h] || (liveCP[p][h] = {}); const e = m[pid] || (m[pid] = { pay: 0, qty: 0 }); e.pay += pay; e.qty += qty;
      } else if (cid) {
        const e = vidRev[cid] || (vidRev[cid] = { a: 0, b: 0, pid }); e[p] += pay;
      }
    }

    const priceOf = e => e && e.qty ? { avg: +(e.sum / e.qty).toFixed(2), qty: e.qty, points: Object.entries(e.pts).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([u, q]) => ({ price: +u, qty: q })) } : null;
    const nameOf = id => (prods[id] && prods[id].name) || "";
    // ── 최근 30일 매출 TOP 50 크리에이터 (영상을 계속 올리는지: 판매가 난 영상의 포스팅일 기준)
    const vidsOf = {};
    for (const r of histMeta.slice(1)) { const cid = String(r[2] || "").trim(), h = String(r[0] || "").trim().toLowerCase(); if (cid && h && /video/i.test(String(r[1] || ""))) (vidsOf[h] = vidsOf[h] || new Set()).add(cid); }
    const end = a2, d7 = addDays(end, -6), d14 = addDays(end, -13), d30 = addDays(end, -29);
    const topCreators = Object.values(TC).sort((x, y) => y.gmv - x.gmv).slice(0, 50).map(t => {
      const posts = [...(vidsOf[t.h] || [])].map(postDate).filter(Boolean).filter(d => d <= end).sort();
      const sum = (i0, i1) => t.spark.slice(i0, i1).reduce((s, v) => s + v, 0);
      return { h: t.h, gmv: Math.round(t.gmv), video: Math.round(t.video), live: Math.round(t.live), other: Math.round(t.other),
        last7: Math.round(sum(23, 30)), prev7: Math.round(sum(16, 23)), spark: t.spark.map(Math.round), lastSale: t.lastSale,
        videosWithSales30: Object.keys(t.vids).length,
        posts7: posts.filter(d => d >= d7).length, posts14: posts.filter(d => d >= d14).length, posts30: posts.filter(d => d >= d30).length,
        lastPost: posts.length ? posts[posts.length - 1] : null, totalVideos: posts.length,
        topProducts: Object.entries(t.prods).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([pid, v]) => ({ pid, name: nameOf(pid), pay: Math.round(v) })) };
    });

    // ── 소재별 광고성과
    const CR = useD1 ? D1_ITEM_H : (av(4)[0]) || [];
    const ci = { date: 0, cid: colIndex(CR, "소재ID"), camp: colIndex(CR, "캠페인명"), campId: colIndex(CR, "캠페인ID"), spend: colIndex(CR, "지출금액"), orders: colIndex(CR, "주문수"), gmv: colIndex(CR, "총매출(GMV)"), imp: colIndex(CR, "상품노출수"), clk: colIndex(CR, "상품클릭수"), v6: colIndex(CR, "6초시청률") };
    const cre = {}, si = Object.fromEntries(sDates.map((k, i) => [k, i]));
    for (const r of (useD1 ? d1.item.map(x => D1_ITEM_H.map(k => x[k])) : ((ab && ab.data.valueRanges[0].values) || []))) {
      const k = dkey(r[0]); if (!k) continue;
      const p = per(k), sx = si[k]; if (!p && sx === undefined) continue;
      const cid = String(r[ci.cid] || "").trim(); if (!/^\d{6,}$/.test(cid)) continue;
      const camp = String(r[ci.camp] || "");
      const key = cid + "|" + camp;
      const e = cre[key] || (cre[key] = { cid, camp, pid: campPid(r[ci.campId], camp), a: { s: 0, g: 0, o: 0, i: 0, c: 0 }, b: { s: 0, g: 0, o: 0, i: 0, c: 0 }, ss: sDates.map(() => 0), sg: sDates.map(() => 0) });
      if (sx !== undefined) { e.ss[sx] += num(r[ci.spend]); e.sg[sx] += num(r[ci.gmv]); }
      if (!p) continue;
      e[p].s += num(r[ci.spend]); e[p].g += num(r[ci.gmv]); e[p].o += num(r[ci.orders]); e[p].i += num(r[ci.imp]); e[p].c += num(r[ci.clk]);
    }
    const creatives = Object.values(cre).filter(e => e.a.s + e.b.s + e.a.g + e.b.g > 0).map(e => ({
      cid: e.cid, camp: e.camp, pid: e.pid, product: nameOf(e.pid), creator: creatorOf[e.cid] || null, posted: postDate(e.cid),
      a: { spend: r2(e.a.s), gmv: r2(e.a.g), orders: e.a.o, imp: e.a.i, clk: e.a.c },
      b: { spend: r2(e.b.s), gmv: r2(e.b.g), orders: e.b.o, imp: e.b.i, clk: e.b.c },
      afRev: vidRev[e.cid] ? { a: r2(vidRev[e.cid].a), b: r2(vidRev[e.cid].b) } : null,
      spark: { spend: e.ss.map(Math.round), gmv: e.sg.map(Math.round) }
    })).sort((x, y) => Math.abs(y.a.gmv - y.b.gmv) - Math.abs(x.a.gmv - x.b.gmv));

    // ── 크리에이터 발굴: 첫 매출 · 자주 올리는 크리에이터. 여기서 오류가 나도 나머지 응답은 살린다
    let cviews = { firstSales: null, posters: null }, cvErr = null;
    try { cviews = creatorViews({ TC, dates: histDates, meta: histMeta, vidsOf, a, a2, nameOf }); } catch (e) { cvErr = String((e && e.message) || e); }

    // ── Creative Boost (소재별 부스트 조정 내역). 탭이 없으면 null
    const boosts = T.boost ? buildBoosts(av(5), cre, sDates, creatorOf, nameOf) : null;

    // ── Kill 탭 (끈 소재 기록: 조정 일자, 캠페인명, 소재 ID, …, Reactivate 여부·일자). 탭이 없으면 null
    const kills = T.kill ? buildKills(av(6)) : null;

    // ── 브랜드 라이브 세션
    const BL = mv(1), BH = BL[0] || [];
    const bi = n => colIndex(BH, n);
    const bcols = { handle: bi("Handle"), title: bi("Room name"), start: bi("Start time"), dur: bi("LIVE duration"), gmv: bi("LIVE-attributed GMV"), items: bi("LIVE-attributed items sold"), sku: bi("LIVE-attributed SKU orders"), cust: bi("Attributed customers"), orders: bi("LIVE orders"), viewers: bi("Viewers"), views: bi("Views"), clicks: bi("LIVE product clicks"), impr: bi("LIVE impressions"), avgview: bi("Avg. viewing duration"), followers: bi("New followers"), auction: bi("LIVE auction-attributed GMV") };
    const blive = { a: [], b: [] };
    const bday = { dates: tDates, minutes: zeros(), impr: zeros(), viewers: zeros(), clicks: zeros(), orders: zeros(), gmv: zeros() };
    let lastPrev = null;
    const sheetSess = [], brandH = new Set(["dalba_global"]);
    for (const r of BL.slice(1)) {
      const k = dkey(r[0]); if (!k || r.length < 8) continue;
      const s = { date: k, handle: r[bcols.handle], title: r[bcols.title], start: r[bcols.start], minutes: mins(r[bcols.dur]) };
      for (const f of ["gmv", "items", "sku", "cust", "orders", "viewers", "views", "clicks", "impr", "avgview", "followers", "auction"]) s[f] = bcols[f] >= 0 ? num(r[bcols[f]]) : 0;
      if (s.handle) brandH.add(String(s.handle).trim().toLowerCase()); sheetSess.push(s);
    }
    // 방송 값은 TikTok API(D1 live_sessions)가 기준. API에 없는 칸(라이브 노출·주문 수·옥션)만 같은 방송의 시트 값을 붙인다. D1에 없는 날은 시트 그대로.
    const liveD = await liveP, useL = !!(liveD && !liveD.error && liveD.rows.length), liveDays = useL ? liveD.days : {};
    const hm = v => { const m = String(v || "").match(/(\d{1,2}):(\d{2})/); return m ? +m[1] * 60 + +m[2] : -1; };
    const allSess = sheetSess.filter(s => !liveDays[s.date]);
    if (useL) for (const x of liveD.rows) { if (!brandH.has(x.h)) continue;
      const m = sheetSess.filter(s => s.date === x.date && String(s.handle).trim().toLowerCase() === x.h && Math.abs(hm(s.start) - hm(x.start)) <= 3)[0];
      allSess.push({ date: x.date, handle: x.h, title: x.title, start: x.start, minutes: x.minutes, gmv: x.gmv, items: x.items, sku: x.sku, cust: x.cust, orders: m ? m.orders : x.sku, viewers: x.viewers, views: x.views, clicks: x.clicks, impr: m ? m.impr : 0, avgview: x.avgview, followers: x.followers, auction: m ? m.auction : 0 }); }
    allSess.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : hm(x.start) - hm(y.start)));
    for (const s of allSess) { const k = s.date;
      if (ti[k] !== undefined && s.handle === "dalba_global") for (const f of ["minutes", "impr", "viewers", "clicks", "orders", "gmv"]) bday[f][ti[k]] += s[f];
      const p = per(k); if (p) blive[p].push(s);
      else if (k < a && (!lastPrev || k >= lastPrev[0].date) && s.handle === "dalba_global") { if (lastPrev && lastPrev[0].date !== k) lastPrev = null; (lastPrev = lastPrev || []).push(s); }
    }

    // ── AF 라이브 세션 → 크리에이터
    const afl = { a: {}, b: {} }, aspark = {};
    if (aliveSpan) {
      const AH = mbv(rangesMain.aliveH)[0] || [];
      const ai = n => colIndex(AH, n);
      const ac = { h: ai("Handle"), start: ai("Start time"), dur: ai("LIVE duration"), gmv: ai("LIVE-attributed GMV"), items: ai("LIVE-attributed items sold"), viewers: ai("Viewers"), clicks: ai("LIVE product clicks") };
      for (const r of mbv(rangesMain.alive)) {
        const k = dkey(r[ac.start]); if (!k) continue;
        const h = String(r[ac.h] || "").trim().toLowerCase(); if (!h) continue;
        if (si[k] !== undefined) { const sp = aspark[h] || (aspark[h] = sDates.map(() => 0)); sp[si[k]] += num(r[ac.gmv]); }
        const p = per(k); if (!p) continue;
        const e = afl[p][h] || (afl[p][h] = { sessions: 0, minutes: 0, gmv: 0, items: 0, viewers: 0, clicks: 0 });
        e.sessions++; e.minutes += mins(r[ac.dur]); e.gmv += num(r[ac.gmv]); e.items += num(r[ac.items]); e.viewers += num(r[ac.viewers]); e.clicks += num(r[ac.clicks]);
      }
    }
    if (useL) { // 제휴 라이브도 D1에 있는 날은 API 값으로 바꾼다
      for (const p of ["a", "b"]) afl[p] = {}; for (const h in aspark) delete aspark[h];
      const put = (k, h, v) => { if (si[k] !== undefined) { const sp = aspark[h] || (aspark[h] = sDates.map(() => 0)); sp[si[k]] += v.gmv; }
        const p = per(k); if (!p) return; const e = afl[p][h] || (afl[p][h] = { sessions: 0, minutes: 0, gmv: 0, items: 0, viewers: 0, clicks: 0 });
        e.sessions++; e.minutes += v.minutes; e.gmv += v.gmv; e.items += v.items; e.viewers += v.viewers; e.clicks += v.clicks; };
      for (const x of liveD.rows) if (!brandH.has(x.h)) put(x.date, x.h, x);
      if (aliveSpan) { const AH = mbv(rangesMain.aliveH)[0] || [], ai = n => colIndex(AH, n), ac = { h: ai("Handle"), start: ai("Start time"), dur: ai("LIVE duration"), gmv: ai("LIVE-attributed GMV"), items: ai("LIVE-attributed items sold"), viewers: ai("Viewers"), clicks: ai("LIVE product clicks") };
        for (const r of mbv(rangesMain.alive)) { const k = dkey(r[ac.start]), h = String(r[ac.h] || "").trim().toLowerCase(); if (!k || !h) continue;
          if (liveDays[k]) { const p = per(k), e = p && afl[p][h]; if (e) { e.viewers += num(r[ac.viewers]); e.clicks += num(r[ac.clicks]); } continue; } // 제휴 라이브의 시청자·클릭은 API에 없다 → 시트 값
          put(k, h, { minutes: mins(r[ac.dur]), gmv: num(r[ac.gmv]), items: num(r[ac.items]), viewers: num(r[ac.viewers]), clicks: num(r[ac.clicks]) }); } }
    }
    const liveSheetDates = [...new Set([...sheetSess.map(s => s.date)].filter(k => per(k) && !liveDays[k]))].sort();
    const creators = [...new Set([...Object.keys(afl.a), ...Object.keys(afl.b)])]
      .map(h => ({ h, a: afl.a[h] || null, b: afl.b[h] || null, products: { a: liveCP.a[h] || {}, b: liveCP.b[h] || {} }, spark: (aspark[h] || []).map(Math.round) }))
      .filter(c => (c.a && c.a.gmv > 0) || (c.b && c.b.gmv > 0));

    const out = {
      periods: { a: [a, a2], b: [b, b2], days }, avail: { ...avail, prod: !!prodSpan || Object.keys(d1Day).some(k => per(k)), orders: !!ordSpan || useO },
      store, traffic: useS ? storeTr : null, ads, daily, trend, sparkDates: sDates, topCreators,
      products: Object.values(prods).map(p => ({ ...p, ads: adByPid[p.id] || null, price: { a: priceOf(price.a[p.id]), b: priceOf(price.b[p.id]) } })).sort((x, y) => (y.a.gmv + y.b.gmv) - (x.a.gmv + x.b.gmv)),
      creatives, troi, boosts, kills, firstSales: cviews.firstSales, posters: cviews.posters, ...(cvErr ? { creatorViewsError: cvErr } : {}),
      brandLive: { a: blive.a, b: blive.b, lastBeforeA: lastPrev, daily: bday },
      afLive: creators,
      source: { main: MAIN, ads: ADS, adsFrom: useD1 ? "d1" : "sheet", ...(adsWhy ? { adsNote: adsWhy } : {}), salesFrom: useS ? "d1" : "sheet", ...(salesWhy ? { salesNote: salesWhy } : {}), ...(sheetDates.length ? { sheetDates } : {}), ...(estDates.length ? { splitEst: estDates } : {}), ordersFrom: useO ? "d1" : "sheet", ...(ordWhy ? { ordersNote: ordWhy } : {}), liveFrom: useL ? "d1" : "sheet", ...(useL && liveSheetDates.length ? { liveSheetDates } : {}), ...(liveD && liveD.error ? { liveNote: liveD.error } : {}), tabs: Object.fromEntries(Object.entries(T).map(([k, v]) => [k, v ? v.title : null])) }
    };
    // D1을 못 읽어 시트로 돌아간 응답은 기억하지 않는다 (잠깐의 과부하가 10분 넘게 화면에 남지 않게)
    const S0 = out.source || {}, degraded = ([S0.salesNote, S0.adsNote, S0.ordersNote, S0.liveNote].some(n => /D1 [45]\d\d|D1 응답|지연|overloaded|fetch failed/.test(String(n || ""))) || !!(sales && sales.psErr)) && q.sales !== "sheet" && q.ads !== "sheet" && q.live !== "sheet";
    if (degraded) { out.source.degraded = true; res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Cache-Control", "no-store"); res.status(200).json(out); return; }
    MEM[ck] = { ts: Date.now(), val: out };
    send(res, out);
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
};
// 'Creative Boost' 탭 행(조정 일자, End Date, 캠페인명, 소재ID, 일 예산) → 최근 14일 창과 겹치는 조정만.
// 소재별 14일 광고비·매출(같은 소재 ID의 모든 캠페인 합)을 함께 붙인다.
// Cloudflare D1에서 광고 원본을 받는다 (시트의 '캠페인 광고성과' · '소재별 광고성과'와 같은 열 이름).
//  캠페인은 30일, 소재는 14일. 소재는 행이 많아 날짜를 나눠 동시에 받는다.
const D1_CAMP_H = ["날짜", "캠페인ID", "지출금액", "주문수", "총매출(GMV)", "ROI", "PRODUCT ID"];
const D1_ITEM_H = ["날짜", "소재ID", "캠페인명", "캠페인ID", "지출금액", "주문수", "총매출(GMV)", "상품노출수", "상품클릭수", "6초시청률"];
let D1_META = null;
async function adsFromD1(lo30, lo14, hi) {
  const { d1, d1Rows } = require("./d1.js");
  if (!D1_META || Date.now() - D1_META.ts > 600000) {
    const j = await d1("datasets"); const m = {}; for (const r of j.rows || []) m[r.dataset] = r; D1_META = { ts: Date.now(), m };
  }
  const mc = D1_META.m.ads_gmv_campaign, mi = D1_META.m.ads_gmv_item;
  if (!mc || !mi) throw new Error("D1에 광고 데이터셋이 없습니다");
  const out = { campFirst: mc.first, itemFirst: mi.first, camp: [], item: [], campMax: "", itemMax: "" };
  if (mc.first > lo30 || mi.first > lo14) return out; // 기간이 모자라면 받지 않는다
  const parse = r => (typeof r.data === "string" ? JSON.parse(r.data) : r.data) || {};
  const chunks = []; for (let k = lo14; k <= hi; k = addDays(k, 2)) { const e = addDays(k, 1); chunks.push([k, e > hi ? hi : e]); } // 이틀씩(약 3~4천 행) → 한 번에 한 쪽
  const [camp, ...items] = await Promise.all([d1Rows("ads_gmv_campaign", lo30, hi), ...chunks.map(([f, t]) => d1Rows("ads_gmv_item", f, t))]);
  out.camp = camp.map(parse); out.item = items.flat().map(parse);
  for (const x of out.camp) { const k = dkey(x["날짜"]); if (k && k > out.campMax) out.campMax = k; }
  for (const x of out.item) { const k = dkey(x["날짜"]); if (k && k > out.itemMax) out.itemMax = k; }
  return out;
}
// Cloudflare D1에서 매출 원본을 받는다 (dalba-check 가 TikTok Shop API로 매일 쌓는 값).
//  product_daily          제품×일자 매출·주문·수량            → 시트 '제품별 유입매출 RAW'의 GMV·Orders·Items 와 같다 (12/6 대조: 일치)
//  product_channel_daily  제품×일자×콘텐츠 유형(LIVE·VIDEO·PRODUCT_CARD), 제휴 주문 금액·유입 지표
//                         → 제휴 금액은 시트의 Creator LIVE/video-attributed GMV 와 같다 (대조: 일치).
//                           유형별 합계(total)는 시트·매장 분석과 귀속 방식이 달라 그대로 쓰지 않는다.
//  shop_daily             매장 일자별 LIVE·VIDEO·PRODUCT_CARD 매출   → 시트의 (셀러+제휴) 채널 합과 같다 (대조: 일치)
let NAME_MEM = null;
async function salesFromD1(lo30, hi) {
  const { d1, d1Rows } = require("./d1.js");
  const parse = r => (typeof r.data === "string" ? JSON.parse(r.data) : r.data) || {};
  const amt = v => num(v && typeof v === "object" ? v.amount : v);
  const chunk = n => { const out = []; for (let k = lo30; k <= hi; k = addDays(k, n)) { const e = addDays(k, n - 1); out.push([k, e > hi ? hi : e]); } return out; };
  const all = async (ds, n) => (await Promise.all(chunk(n).map(([f, t]) => d1Rows(ds, f, t)))).flat();
  const namesP = NAME_MEM && Date.now() - NAME_MEM.ts < 3600000 ? Promise.resolve(NAME_MEM.m) : d1("products").then(j => { const m = {}; for (const r of j.rows || []) m[r.product_id] = r.name; NAME_MEM = { ts: Date.now(), m }; return m; }).catch(() => ({}));
  const [pdR, pcR, shR, names, psR] = await Promise.all([all("product_daily", 16), all("product_channel_daily", 8), d1Rows("shop_daily", lo30, hi), namesP, all("product_source_daily", 4).catch(() => all("product_source_daily", 4)).catch(() => null)]);
  const out = { pd: {}, pc: {}, ps: {}, shop: {}, names };
  // product_source_daily: 셀러 센터 제품 분석과 같은 유입별 실제 값 (12/6 시트 대조: 채널별 전부 일치). [매출, 노출, 순방문, 구매자]
  const src = (o, g) => { o = o || {}; return [amt(o[g]), num(o.product_impressions), num(o.unique_clicks), num(o.estimated_customers)]; };
  if (!psR) out.psErr = true; // 두 번 다 실패 → 추정으로 계산하고 source.splitEst 로 알린다
  for (const r of psR || []) { const d = parse(r), k = r.date, t = d.total_performance; if (!k || !d.id || !t) continue;
    (out.ps[k] = out.ps[k] || {})[String(d.id)] = { gmv: amt(t.gmv), orders: num(t.orders), items: num(t.items_sold), imp: num(t.product_impressions), uimp: num(t.unique_product_impressions), clk: num(t.product_clicks), uclk: num(t.unique_clicks), atc: num(t.add_cart_count),
      sl: src(d.seller_live_performance, "attributed_gmv"), sv: src(d.seller_video_performance, "attributed_gmv"), pc: src(d.seller_product_card_performance, "attributed_gmv"),
      cl: src(d.affiliate_live_performance, "live_attributed_gmv"), cv: src(d.affiliate_video_performance, "attributed_video_gmv"),
      lv: (L => ({ orders: num(L.attributed_orders), items: num(L.attributed_sold_items), imp: num(L.product_impressions), clk: num(L.product_clicks), atc: num(L.add_cart_count), uclk: num(L.unique_clicks) }))(d.seller_live_performance || {}) }; }
  for (const r of pdR) { const d = parse(r), k = r.date, o = d.overall_performance || {}; if (!k || !d.id) continue; (out.pd[k] = out.pd[k] || {})[String(d.id)] = { gmv: amt(o.gmv), orders: num(o.orders), items: num(o.items_sold) }; }
  for (const r of pcR) { const d = parse(r), k = r.date; if (!k || !d.product_id) continue; const T = d.traffic || {};
    ((out.pc[k] = out.pc[k] || {})[String(d.product_id)] = out.pc[k][String(d.product_id)] || {})[d.content_type] = { tot: num((d.total || {}).gmv), af: Math.max(0, num((d.affiliate || {}).gmv)), imp: num(T.impressions), pv: num(T.page_views), upv: num(T.avg_unique_page_views) }; }
  for (const r of shR) { const d = parse(r), k = r.date, g = (d.sales || {}).gmv || {}; if (!k) continue; const o = out.shop[k] = { gmv: amt(g.overall), visitors: num((d.traffic || {}).avg_visitors) }; for (const x of g.breakdowns || []) o[x.type] = amt(x.gmv); }
  return out;
}
// D1 라이브 방송(live_sessions: 브랜드·제휴 모두). date = 방송 시작일(LA). days = 방송이 하나라도 있는 날
async function liveFromD1(lo30, hi) {
  const { d1Rows } = require("./d1.js");
  const parse = r => (typeof r.data === "string" ? JSON.parse(r.data) : r.data) || {};
  const amt = v => num(v && typeof v === "object" ? v.amount : v);
  const chunks = []; for (let k = lo30; k <= hi; k = addDays(k, 6)) { const e = addDays(k, 5); chunks.push([k, e > hi ? hi : e]); }
  const fmt = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: false });
  const out = { rows: [], days: {} };
  for (const r of (await Promise.all(chunks.map(([f, t]) => d1Rows("live_sessions", f, t)))).flat()) { const d = parse(r), S = d.sales_performance || {}, I = d.interaction_performance || {}; if (!r.date || !d.username) continue;
    const st = +d.start_time || 0, en = +d.end_time || 0, t = st ? fmt.format(new Date(st * 1000)).replace(/ 0(\d):/, " $1:").replace(/ 24:/, " 0:") : "";
    out.days[r.date] = true;
    out.rows.push({ date: r.date, h: String(d.username).trim().toLowerCase(), title: d.title || "", start: t, minutes: st && en > st ? Math.round((en - st) / 60) : 0, gmv: amt(S.gmv), items: num(S.items_sold), sku: num(S.sku_orders), cust: num(S.customers),
      viewers: num(I.viewers), views: num(I.views), clicks: num(I.product_clicks), avgview: num(I.avg_viewing_duration), followers: num(I.new_followers) }); }
  return out;
}
// D1 제휴 주문(affiliate_orders, 주문 생성일 LA 기준) → 시트 '주문별 AF 매출 RAW' 와 같은 칸 배치의 행.
//  금액은 판매가 × 수량 (product_channel_daily 의 제휴 금액과 같은 기준). 이틀씩 나눠 동시에 받는다.
async function ordersFromD1(lo30, hi) {
  const { d1Rows } = require("./d1.js");
  const parse = r => (typeof r.data === "string" ? JSON.parse(r.data) : r.data) || {};
  const amt = v => num(v && typeof v === "object" ? v.amount : v);
  const chunks = []; for (let k = lo30; k <= hi; k = addDays(k, 2)) { const e = addDays(k, 1); chunks.push([k, e > hi ? hi : e]); }
  const rows = [];
  for (let i = 0; i < chunks.length; i += 6) { // 한 번에 6묶음씩 (D1 과부하 방지)
    const part = await Promise.all(chunks.slice(i, i + 6).map(([f, t]) => d1Rows("affiliate_orders", f, t)));
    for (const r of part.flat()) { const o = parse(r); if (!r.date) continue;
      for (const k of o.skus || []) { const q = num(k.quantity) || 1, v = amt(k.price) * q, row = [];
        row[0] = r.date; row[2] = String(k.product_id || ""); row[5] = v; row[6] = v; row[8] = q; row[12] = String(k.creator_username || "").toLowerCase(); row[13] = String(k.content_type || ""); row[14] = String(k.content_id || "");
        rows.push(row); } }
  }
  return { rows };
}
// 날짜별·제품별 최종 값. cl(AF 라이브)·cv(AF 영상)는 제휴 주문 금액 그대로.
// 셀러 몫(매출 − 제휴 라이브·영상·상품카드)을 sl(브랜드 라이브)·sv(셀러 영상)·pc(상품카드)로 나누는 비율은
//   · (hint 를 주면) 그 날 시트 합계가 D1과 맞을 때 시트의 제품별 비율을 쓴다. 지금은 hint 없이 부른다 = 항상 아래 방식
//   · 시트가 비었거나 틀린 날은 D1 유형별 값을 출발점으로, 채널 합이 매장 분석(shop_daily)과 맞도록 맞춘다 → 매장 합은 정확, 제품별 구분은 추정 (_est)
function splitSales(S, hint) {
  const out = {}, Z = { tot: 0, af: 0, imp: 0, pv: 0, upv: 0 };
  for (const k of Object.keys(S.ps || {})) { // 유입별 실제 값이 있는 날: 추정 없이 그대로
    const o = out[k] = {};
    for (const id in S.ps[k]) { const v = S.ps[k][id]; if (!(v.gmv > 0 || v.orders > 0 || v.imp > 0)) continue; const tr = {};
      for (const c of ["cv", "cl", "sv", "sl", "pc"]) tr[c] = [v[c][1], v[c][2], v[c][3]];
      o[id] = { gmv: v.gmv, orders: v.orders, items: v.items, cl: v.cl[0], cv: v.cv[0], sl: v.sl[0], sv: v.sv[0], pc: v.pc[0], imp: v.imp, uimp: v.uimp, clk: v.clk, uclk: v.uclk, atc: v.atc, tr, lv: v.lv }; }
    Object.defineProperty(o, "_real", { value: true, enumerable: false });
  }
  for (const k of Object.keys(S.pd)) { if (out[k]) continue;
    const P = S.pd[k], CH = S.pc[k] || {}, H = hint[k] || null, sh = S.shop[k] || null;
    let dsum = 0, hsum = 0; for (const id in P) dsum += P[id].gmv; if (H) for (const id in H) hsum += H[id].gmv;
    const sane = !!H && Math.abs(hsum - dsum) <= dsum * 0.005 + 1;
    const rows = [], af = [0, 0, 0];
    for (const id in P) { const c = CH[id] || {}, L = c.LIVE || Z, V = c.VIDEO || Z, K = c.PRODUCT_CARD || Z, G = P[id].gmv;
      const imp = L.imp + V.imp + K.imp; if (!(G > 0 || P[id].orders > 0 || imp > 0)) continue;
      const R = Math.max(0, G - L.af - V.af - K.af); af[0] += L.af; af[1] += V.af; af[2] += K.af;
      let w = sane && H[id] ? [H[id].sl, H[id].sv, H[id].pc] : [Math.max(0, L.tot - L.af), Math.max(0, V.tot - V.af), Math.max(0, K.tot - K.af)];
      w = w.map(x => (x > 0 ? x : 0)); let ws = w[0] + w[1] + w[2]; if (!(ws > 0)) { w = [0, 0, 1]; ws = 1; }
      rows.push({ id, R, x: w.map(v => R * v / ws), v: { gmv: G, orders: P[id].orders, items: P[id].items, cl: L.af, cv: V.af, imp, clk: L.pv + V.pv + K.pv, uclk: L.upv + V.upv + K.upv, tr: { live: [L.imp, L.upv], video: [V.imp, V.upv], card: [K.imp, K.upv] } } });
    }
    if (!sane && sh) { // 채널 합을 매장 분석 값에 맞춘다 (행 합 = 제품 셀러 몫, 열 합 = 매장 셀러 채널)
      let T = [Math.max(0, (sh.LIVE || 0) - af[0]), Math.max(0, (sh.VIDEO || 0) - af[1]), Math.max(0, (sh.PRODUCT_CARD || 0) - af[2])];
      const ts = T[0] + T[1] + T[2], rs = rows.reduce((x, r) => x + r.R, 0);
      if (ts > 0 && rs > 0) { T = T.map(v => v * rs / ts);
        for (let it = 0; it < 12; it++) {
          for (let j = 0; j < 3; j++) { const cs = rows.reduce((x, r) => x + r.x[j], 0); if (cs > 0) for (const r of rows) r.x[j] *= T[j] / cs; }
          for (const r of rows) { const q = r.x[0] + r.x[1] + r.x[2]; if (q > 0) for (let j = 0; j < 3; j++) r.x[j] *= r.R / q; }
        } }
    }
    const o = out[k] = {}; for (const r of rows) o[r.id] = { ...r.v, sl: r.x[0], sv: r.x[1], pc: r.x[2] };
    if (!sane) Object.defineProperty(o, "_est", { value: true, enumerable: false });
  }
  return out;
}
module.exports.splitSales = splitSales;
function buildBoosts(rows, cre, sDates, creatorOf, nameOf) {
  const w0 = sDates[0], byCid = {};
  for (const e of Object.values(cre)) {
    const o = byCid[e.cid] || (byCid[e.cid] = { ss: sDates.map(() => 0), sg: sDates.map(() => 0), pid: "", top: -1 });
    let t = 0; e.ss.forEach((v, i) => { o.ss[i] += v; o.sg[i] += e.sg[i]; t += v + e.sg[i]; });
    if (e.pid && t > o.top) { o.top = t; o.pid = e.pid; }
  }
  const out = [];
  for (const r of rows || []) {
    const s = dkey(r[0]), e = dkey(r[1]), cid = String(r[3] || "").trim();
    if (!s || !/^\d{6,}$/.test(cid)) continue;
    const end = e && e > s ? e : addDays(s, 3);
    if (end <= w0) continue;
    const c = byCid[cid];
    out.push({ start: s, end, camp: String(r[2] || "").trim(), cid, budget: num(r[4]), pid: c ? c.pid : "", product: c && c.pid ? nameOf(c.pid) : "",
      creator: creatorOf[cid] || null, posted: postDate(cid), spark: c ? { spend: c.ss.map(r2), gmv: c.sg.map(r2) } : null });
  }
  return out;
}
module.exports.buildBoosts = buildBoosts;
// Kill 탭: 첫 줄이 머리말(조정 일자 · 캠페인명 · 소재 ID · … · Reactivate 여부 · Reactivate 일자). 열이 늘어도 머리말로 위치를 찾는다
function buildKills(rows) {
  const out = [], H = ((rows || [])[0] || []).map(x => String(x || "").replace(/\s/g, ""));
  const cY = H.findIndex(x => x.includes("Reactivate여부")), cD = H.findIndex(x => x.includes("Reactivate일자"));
  for (const r of (rows || []).slice(1)) {
    const date = dkey(r[0]), cid = String(r[2] || "").trim();
    if (!date || !/^\d{15,20}$/.test(cid)) continue;
    out.push({ date, camp: String(r[1] || "").trim(), cid, react: cY >= 0 ? String(r[cY] || "").trim() : "", reactDate: cD >= 0 ? dkey(r[cD]) : null });
  }
  return out;
}
module.exports.buildKills = buildKills;
// 크리에이터 발굴용 집계 (첫 매출 · 자주 올리는 크리에이터).
//  dates/meta: '주문별 AF 매출 RAW' 탭 전체의 날짜 열(A)과 크리에이터·콘텐츠 유형·콘텐츠 ID 열(M:O). 같은 행 번호끼리 짝.
//  TC: 최근 30일 크리에이터별 집계 (기준 기간 A의 매출·영상·제품 포함)
//  영상은 판매가 한 번이라도 난 것만 시트에 있다 → '새 영상'은 '판매가 난 새 영상'을 뜻한다.
function creatorViews({ TC, dates, meta, vidsOf, a, a2, nameOf }) {
  const firstC = {}, firstV = {};
  for (let i = 1; i < meta.length; i++) {
    const k = dkey((dates[i] || [])[0]); if (!k) continue;
    const r = meta[i] || [], h = String(r[0] || "").trim().toLowerCase(), cid = String(r[2] || "").trim();
    if (h && (!firstC[h] || k < firstC[h])) firstC[h] = k;
    if (cid && /video/i.test(String(r[1] || "")) && (!firstV[cid] || k < firstV[cid])) firstV[cid] = k;
  }
  const inA = k => k && k >= a && k <= a2, R = v => Math.round(v);
  const top = (o, n) => Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, n);
  const vidOf = (t, cid, pay) => ({ cid, pay: R(pay), posted: postDate(cid), pid: t.vpid[cid] || "", product: nameOf(t.vpid[cid] || "") });
  const L = Object.values(TC);
  // 1) 기준 기간에 처음 매출이 난 크리에이터 / 처음 팔린 영상
  const newC = L.filter(t => inA(firstC[t.h])).map(t => ({ h: t.h, pay: R(t.pa), orders: t.na, live: R(t.la),
    products: top(t.pra, 3).map(([pid, v]) => ({ pid, name: nameOf(pid), pay: R(v) })),
    videos: top(t.va, 5).map(([cid, v]) => vidOf(t, cid, v)) })).sort((x, y) => y.pay - x.pay);
  const newV = [];
  for (const t of L) for (const [cid, v] of Object.entries(t.va)) if (inA(firstV[cid])) newV.push({ ...vidOf(t, cid, v), h: t.h, newCreator: inA(firstC[t.h]), creatorSince: firstC[t.h] || null, gmv30: R(t.gmv) });
  newV.sort((x, y) => y.pay - x.pay);
  // 2) 최근 7일에 (판매가 난) 영상을 2개 이상 올린 크리에이터
  const d7 = addDays(a2, -6), d14 = addDays(a2, -13), d30 = addDays(a2, -29);
  const sum = (A, i0, i1) => A.slice(i0, i1).reduce((s, v) => s + v, 0);
  const posters = L.map(t => {
    const posts = [...(vidsOf[t.h] || [])].map(cid => ({ cid, d: postDate(cid) })).filter(x => x.d && x.d <= a2);
    const p7 = posts.filter(x => x.d >= d7).sort((x, y) => (x.d < y.d ? 1 : x.d > y.d ? -1 : 0));
    return { h: t.h, posts7: p7.length, posts14: posts.filter(x => x.d >= d14).length, posts30: posts.filter(x => x.d >= d30).length,
      gmv30: R(t.gmv), last7: R(sum(t.spark, 23, 30)), prev7: R(sum(t.spark, 16, 23)), live30: R(t.live), since: firstC[t.h] || null,
      videos: p7.slice(0, 8).map(x => vidOf(t, x.cid, t.vids[x.cid] || 0)),
      topProducts: top(t.prods, 2).map(([pid, v]) => ({ pid, name: nameOf(pid), pay: R(v) })) };
  }).filter(x => x.posts7 >= 2).sort((x, y) => y.posts7 - x.posts7 || y.last7 - x.last7);
  return { firstSales: { nCreators: newC.length, nVideos: newV.length, creators: newC.slice(0, 150), videos: newV.slice(0, 200) },
    posters: { n: posters.length, from: d7, list: posters.slice(0, 150) } };
}
module.exports.creatorViews = creatorViews;
function send(res, out) {
  res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=3600");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.status(200).json(out);
}
