// 매출/광고 분석기 챗봇. 화면이 이미 읽어 둔 데이터를 요약(ctx)해서 보내면, 그 데이터만 근거로 답한다.
//  POST /api/chat  { ctx?: "<요약 JSON 문자열>", screen?: {a,a2,b,b2}, rules?, messages: [{role: "user"|"assistant", content}] }
//  - ctx(화면 데이터 요약)가 질문한 날짜를 덮지 못하면 AI가 load_period 도구로 그 기간을 직접 읽는다.
//    먼저 Cloudflare D1(dalba-check 가 쌓는 TikTok 원본, 조회 0.2초)에서 읽고, D1에 없는 날짜만 시트(/api/why 와 같은 계산)로 읽는다. 모두 읽기 전용.
//    그래서 화면이 다 뜨기 전에도, 화면과 다른 날짜도 물어볼 수 있다.
//  GET  /api/chat  → { ready }  (키가 설정돼 있는지)
//  - 이 사이트 화면에서 보낸 요청만 받는다 (Origin 확인). 읽기만 하고 시트·D1에 쓰지 않는다.
//  환경변수: GEMINI_API_KEY (필수), GEMINI_MODEL (선택)
const whyHandler = require("./why");
const DAY = 86400000, isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const addD = (k, n) => new Date(Date.parse(k + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const laToday = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Los_Angeles" }).format(new Date());
const r2 = v => typeof v === "number" ? Math.round(v * 100) / 100 : v;
const rObj = o => { if (!o) return o; const r = {}; for (const k in o) if (o[k]) r[k] = r2(o[k]); return r; };
const short = n => String(n || "").replace(/\[[^\]]*\]\s*/g, "").replace(/White Truffle /i, "").split("|")[0].trim().slice(0, 48);
const RULE_DEF = { days: 7, killRoi: 1, killSpend: 30, warnRoi: 2, goodRoi: 3, boostRoi: 5, boostDaily: 10, boostDays: 3, boostGmv: 100 };
const RULE_NOTE = "최근 days일 기준. KILL 검토: 광고비 killSpend 이상이고 ROI killRoi 미만. 주의: ROI warnRoi 미만. 좋음: ROI goodRoi 이상. 부스팅 권장: ROI boostRoi 이상이고 일 광고비 boostDaily 이상, 매출 난 날 boostDays일 이상, 매출 boostGmv 이상.";

// /api/why 를 같은 배포 안에서 바로 실행해 한 기간의 데이터를 받는다
function loadWhy(query) {
  return new Promise(resolve => {
    const res = { setHeader() {}, status() { return this; }, json(o) { resolve(o); }, send(o) { resolve(o); }, end() { resolve(null); } };
    Promise.resolve().then(() => whyHandler({ method: "GET", query, headers: {} }, res)).catch(e => resolve({ error: String((e && e.message) || e) }));
  });
}
// 화면(why.html chatCtx)과 같은 모양의 요약. 값은 기간 합계 그대로 (일평균으로 바꾸지 않음)
function digest(R, rule) {
  const A = R.periods.a, B = R.periods.b, n = rule.days || 7, sum = X => (X || []).reduce((x, y) => x + (y || 0), 0);
  const kill = {}, bst = {};
  (R.kills || []).forEach(k => { const e = kill[k.cid]; if (!e || k.date > e.date) kill[k.cid] = k; });
  (R.boosts || []).forEach(b => { const e = bst[b.cid]; if (!e || b.start > e.start) bst[b.cid] = b; });
  const pk = p => Math.max(p.a.gmv || 0, p.b.gmv || 0) + ((p.ads && (p.ads.a.spend + p.ads.b.spend)) || 0);
  const products = (R.products || []).filter(p => pk(p) > 0).sort((x, y) => pk(y) - pk(x)).slice(0, 35).map(p => ({ id: p.id, name: short(p.name), a: rObj(p.a), b: rObj(p.b), ad: p.ads ? { a: rObj(p.ads.a), b: rObj(p.ads.b) } : undefined,
    liveA: p.live && p.live.a.gmv ? r2(p.live.a.gmv) : undefined, liveB: p.live && p.live.b.gmv ? r2(p.live.b.gmv) : undefined, priceA: p.price && p.price.a ? p.price.a.avg : undefined, priceB: p.price && p.price.b ? p.price.b.avg : undefined }));
  const C = (R.creatives || []).map(c => ({ c, s7: sum(c.spark.spend.slice(-n)), g7: sum(c.spark.gmv.slice(-n)) }));
  const ck = x => x.c.a.spend + x.c.b.spend + x.s7 / 2 + (x.c.a.gmv + x.c.b.gmv) / 5;
  const creatives = C.filter(x => ck(x) > 0).sort((x, y) => ck(y) - ck(x)).slice(0, 120).map(({ c, s7, g7 }) => { const k = kill[c.cid], b = bst[c.cid];
    return { cid: c.cid, by: c.creator || undefined, product: short(c.product), camp: c.camp, posted: c.posted, sa: r2(c.a.spend), sb: r2(c.b.spend), ga: r2(c.a.gmv), gb: r2(c.b.gmv), s7: r2(s7), g7: r2(g7), sp: c.spark.spend.map(Math.round), gm: c.spark.gmv.map(Math.round),
      kill: k ? (k.react && k.reactDate ? "KILL " + k.date + " → 다시 켬 " + k.reactDate : "KILL " + k.date) : undefined, boost: b ? b.start + "~" + b.end + (b.budget ? " $" + b.budget + "/일" : "") : undefined }; });
  const lo = addD(A[1], -14), kc = {};
  (R.kills || []).filter(k => k.date >= lo).forEach(k => { const key = k.date + " " + k.camp; kc[key] = (kc[key] || 0) + 1; });
  const T = R.trend || {}, trend = {}; for (const k in T) trend[k] = k === "dates" ? T[k] : T[k].map(Math.round);
  const live = L => (L || []).map(x => ({ date: x.date, title: x.title, start: x.start, minutes: x.minutes, gmv: r2(x.gmv), orders: x.orders, viewers: x.viewers, clicks: x.clicks, impr: x.impr }));
  const BL = R.brandLive || {};
  return { ...(R.source && R.source.splitEst ? { 주의: "제품별 sl·sv·pc(셀러 채널) 값은 " + R.source.splitEst.join(", ") + " 에 한해 추정치다. 답할 때 추정이라고 밝힌다" } : {}), 기준기간a: A, 비교기간b: B, 기간일수: R.periods.days, 값: "기간 합계", 광고데이터날짜: R.sparkDates, store: { a: rObj(R.store.a), b: rObj(R.store.b) }, ads: { a: rObj(R.ads.a), b: rObj(R.ads.b) }, trend,
    rules: { ...rule, 설명: RULE_NOTE }, products, creatives, 소재전체수: (R.creatives || []).length,
    troi: (R.troi || []).slice(-40), boosts: (R.boosts || []).filter(b => b.end >= lo).map(b => ({ start: b.start, end: b.end, camp: b.camp, cid: b.cid, by: b.creator || undefined, budget: b.budget || undefined })),
    kills: kc, brandLive: { a: live(BL.a), b: live(BL.b) },
    afLive: (R.afLive || []).slice(0, 15).map(c => ({ h: c.h, a: rObj(c.a), b: rObj(c.b) })),
    creators: (R.topCreators || []).slice(0, 25).map(c => ({ h: c.h, gmv30: c.gmv, video: c.video, live: c.live, last7: c.last7, prev7: c.prev7, posts7: c.posts7, posts30: c.posts30, lastPost: c.lastPost, top: (c.topProducts || []).slice(0, 2).map(t => short(t.name) + " $" + Math.round(t.pay)) })) };
}
// ---------- Cloudflare D1 에서 한 기간을 읽어 요약한다
const { d1, d1Rows } = require("./d1");
const num = v => { const x = +(v && typeof v === "object" ? v.amount : v); return Number.isFinite(x) ? x : 0; };
let NAMES = null;
async function prodNames() {
  if (NAMES && Date.now() - NAMES.ts < 3600000) return NAMES.m;
  const m = {}; try { ((await d1("products")).rows || []).forEach(r => { m[r.product_id] = short(r.name); }); } catch (e) {}
  NAMES = { ts: Date.now(), m }; return m;
}
const chunks = (from, to, n) => { const out = []; for (let k = from; k <= to; k = addD(k, n)) { const e = addD(k, n - 1); out.push([k, e < to ? e : to]); } return out; };
const rowsBy = async (ds, from, to, n) => (await Promise.all(chunks(from, to, n).map(c => d1Rows(ds, c[0], c[1])))).flat().map(r => r.data);
async function loadD1(q, rule) {
  const a = q.a, a2 = q.a2 || a, len = Math.round((Date.parse(a2) - Date.parse(a)) / DAY) + 1;
  const b = q.b || addD(a, -len), b2 = q.b2 || (q.b ? b : addD(a, -1));
  const lenB = Math.round((Date.parse(b2) - Date.parse(b)) / DAY) + 1;
  if (len > 31 || lenB > 31) throw new Error("한 기간은 31일까지 읽을 수 있습니다");
  const P = { a: [a, a2], b: [b, b2] }, small = len + lenB <= 6;
  const both = async (ds, n) => { const [x, y] = await Promise.all([rowsBy(ds, a, a2, n), rowsBy(ds, b, b2, n)]); return { a: x, b: y }; };
  const [names, shop, pch, camp, item, live, aff] = await Promise.all([prodNames(), both("shop_daily", 31), both("product_source_daily", 4).then(x => (x.a.length ? x : both("product_channel_daily", 16))), both("ads_gmv_campaign", 16), both("ads_gmv_item", 2), both("live_sessions", 16),
    small ? both("affiliate_orders", 1) : Promise.resolve(null)]);
  if (!shop.a.length) throw new Error("D1에 그 날짜의 매장 데이터가 없습니다");
  const out = { 출처: "Cloudflare D1 (TikTok API 원본)", 기준기간a: P.a, 비교기간b: P.b, 기간일수: { a: len, b: lenB }, 값: "기간 합계" };
  // 매장
  const CH = { LIVE: "live", VIDEO: "video", PRODUCT_CARD: "card" };
  const shopOf = R => { const o = { gmv: 0, live: 0, video: 0, card: 0, orders: 0, items: 0, refunds: 0, visitors: 0, pageViews: 0 }, daily = [];
    R.forEach(d => { const S = d.sales || {}, g = S.gmv || {}, T = d.traffic || {}, day = { date: d.start_date, gmv: r2(num(g.overall)), orders: S.orders_count || 0, visitors: T.avg_visitors || 0, cvr: T.avg_conversation_rate };
      o.gmv += num(g.overall); (g.breakdowns || []).forEach(x => { const k = CH[x.type]; if (k) { o[k] += num(x.gmv); day[k] = r2(num(x.gmv)); } });
      o.orders += S.orders_count || 0; o.items += S.items_sold || 0; o.refunds += num(S.refunds); o.visitors += T.avg_visitors || 0; o.pageViews += T.avg_page_views || 0; daily.push(day); });
    return { ...rObj(o), 주문전환율: o.visitors ? r2(o.orders / o.visitors * 100) + "%" : undefined, daily: daily.sort((x, y) => x.date < y.date ? -1 : 1) }; };
  out.store = { a: shopOf(shop.a), b: shopOf(shop.b), 설명: "gmv 전체, live·video·card 채널별(셀러+제휴 합), visitors 방문자" };
  // 제품 × 채널 (제휴/셀러 구분)
  const prod = {}, real = !!(pch.a[0] && pch.a[0].total_performance);
  const SRC = { sl: ["seller_live_performance", "attributed_gmv"], sv: ["seller_video_performance", "attributed_gmv"], pc: ["seller_product_card_performance", "attributed_gmv"], cl: ["affiliate_live_performance", "live_attributed_gmv"], cv: ["affiliate_video_performance", "attributed_video_gmv"] };
  if (real) for (const side of ["a", "b"]) pch[side].forEach(d => { const t = d.total_performance || {}, e = prod[d.id] = prod[d.id] || { a: {}, b: {} }, o = e[side], add = (k, v) => { if (v) o[k] = (o[k] || 0) + v; };
    add("gmv", num(t.gmv)); add("orders", t.orders || 0); add("items", t.items_sold || 0); add("imp", t.product_impressions || 0); add("visits", t.unique_clicks || 0); add("buyers", t.estimated_customers || 0);
    for (const k in SRC) { const x = d[SRC[k][0]] || {}; add(k, num(x[SRC[k][1]])); add(k + "Imp", x.product_impressions || 0); add(k + "Vis", x.unique_clicks || 0); add(k + "Buy", x.estimated_customers || 0); } });
  else for (const side of ["a", "b"]) pch[side].forEach(d => { const k = CH[d.content_type]; if (!k) return; const e = prod[d.product_id] = prod[d.product_id] || { a: {}, b: {} }, o = e[side];
    const g = num((d.total || {}).gmv), af = num((d.affiliate || {}).gmv);
    o.gmv = (o.gmv || 0) + g; o.items = (o.items || 0) + ((d.total || {}).items_sold || 0); o[k] = (o[k] || 0) + g; o[k + "Af"] = (o[k + "Af"] || 0) + af; o.pv = (o.pv || 0) + ((d.traffic || {}).page_views || 0); });
  out.products = Object.entries(prod).map(([id, e]) => ({ id, name: names[id] || id, a: rObj(e.a), b: rObj(e.b) })).filter(x => (x.a.gmv || 0) + (x.b.gmv || 0) > 0)
    .sort((x, y) => Math.max(y.a.gmv || 0, y.b.gmv || 0) - Math.max(x.a.gmv || 0, x.b.gmv || 0)).slice(0, 35);
  out.products설명 = real ? "TikTok 제품 분석의 유입별 실제 값. gmv 제품 매출, sl 브랜드(셀러) 라이브, sv 셀러 영상, pc 상품카드(검색·샵 탭 포함), cl AF(제휴) 라이브, cv AF(제휴) 영상 매출. 각 채널 뒤에 Imp 노출, Vis 순방문, Buy 구매자. imp·visits·buyers 는 제품 전체. 채널 합이 gmv 보다 조금 작은 것은 기타 유입 때문" : "gmv 제품 매출, live·video·card 채널별 매출, liveAf·videoAf·cardAf 는 그중 제휴(AF) 주문 금액(추정치라 채널 매출보다 조금 클 수 있다. 그럴 땐 거의 전부 제휴로 본다), pv 상품 페이지 조회";
  // 광고: 캠페인 · 소재
  const cname = {}; [...item.a, ...item.b].forEach(x => { if (x["캠페인명"]) cname[x["캠페인ID"]] = x["캠페인명"]; });
  const agg = (R, key) => { const m = {}; R.forEach(x => { const k = x[key]; if (!k) return; const o = m[k] = m[k] || { spend: 0, gmv: 0, orders: 0, camp: x["캠페인ID"] }; o.spend += num(x["지출금액"]); o.gmv += num(x["총매출(GMV)"]); o.orders += num(x["주문수"]); }); return m; };
  const tot = R => { const o = { spend: 0, gmv: 0, orders: 0 }; R.forEach(x => { o.spend += num(x["지출금액"]); o.gmv += num(x["총매출(GMV)"]); o.orders += num(x["주문수"]); }); return { ...rObj(o), roi: o.spend ? r2(o.gmv / o.spend) : undefined }; };
  out.ads = { a: tot(camp.a), b: tot(camp.b) };
  const ca = agg(camp.a, "캠페인ID"), cb = agg(camp.b, "캠페인ID"), z = { spend: 0, gmv: 0, orders: 0 };
  out.campaigns = [...new Set([...Object.keys(ca), ...Object.keys(cb)])].map(id => { const x = ca[id] || z, y = cb[id] || z; return { camp: cname[id] || "소재 없는 캠페인(라이브 광고로 추정) " + id, sa: r2(x.spend), ga: r2(x.gmv), sb: r2(y.spend), gb: r2(y.gmv), roiA: x.spend ? r2(x.gmv / x.spend) : undefined, roiB: y.spend ? r2(y.gmv / y.spend) : undefined }; })
    .filter(c => c.sa + c.sb > 0).sort((x, y) => (y.sa + y.sb) - (x.sa + x.sb)).slice(0, 40);
  const by = {}; if (aff) [...aff.a, ...aff.b].forEach(o => (o.skus || []).forEach(k => { if (k.content_id && k.creator_username) by[k.content_id] = k.creator_username; }));
  const ia = agg(item.a, "소재ID"), ib = agg(item.b, "소재ID");
  out.creatives = [...new Set([...Object.keys(ia), ...Object.keys(ib)])].map(id => { const x = ia[id] || z, y = ib[id] || z; return { cid: id, by: by[id], camp: cname[(ia[id] || ib[id]).camp], sa: r2(x.spend), ga: r2(x.gmv), sb: r2(y.spend), gb: r2(y.gmv) }; })
    .filter(c => c.sa + c.sb > 0).sort((x, y) => (y.sa + y.sb + (y.ga + y.gb) / 5) - (x.sa + x.sb + (x.ga + x.gb) / 5)).slice(0, 80);
  out.소재전체수 = new Set([...Object.keys(ia), ...Object.keys(ib)]).size;
  out.광고설명 = "소재 cid 가 '프로덕트카드'면 영상이 아닌 상품카드 광고다. sa/sb 기간 a/b 광고비, ga/gb 광고매출. 이 데이터의 소재 값은 해당 기간 합계뿐이라 '최근 7일' 판정(rules)은 기간을 7일로 읽었을 때만 그대로 적용된다";
  out.rules = { ...rule, 설명: RULE_NOTE };
  // 라이브
  const liveOf = R => R.map(d => { const S = d.sales_performance || {}, I = d.interaction_performance || {}; return { who: d.username, title: d.title || undefined, minutes: Math.round((+d.end_time - +d.start_time) / 60) || undefined, gmv: r2(num(S.gmv)), items: S.items_sold || 0, viewers: I.viewers, clicks: I.product_clicks }; })
    .filter(x => x.gmv > 0).sort((x, y) => y.gmv - x.gmv).slice(0, 15);
  out.live = { a: liveOf(live.a), b: liveOf(live.b), 방송수: { a: live.a.length, b: live.b.length }, 설명: "who 가 dalba 로 시작하면 브랜드 라이브, 나머지는 제휴 크리에이터 라이브" };
  // 제휴 크리에이터 (짧은 기간만)
  if (aff) { const cr = {}; for (const side of ["a", "b"]) aff[side].forEach(o => (o.skus || []).forEach(k => { const h = k.creator_username; if (!h) return; const e = cr[h] = cr[h] || { a: 0, b: 0, video: 0, live: 0 }, v = num(k.estimated_commission_base) || num(k.price) * (k.quantity || 1);
      e[side] += v; if (side === "a") { if (k.content_type === "VIDEO") e.video += v; else if (k.content_type === "LIVE") e.live += v; } }));
    out.creators = Object.entries(cr).map(([h, e]) => ({ h, a: r2(e.a), b: r2(e.b), videoA: r2(e.video) || undefined, liveA: r2(e.live) || undefined })).sort((x, y) => Math.max(y.a, y.b) - Math.max(x.a, x.b)).slice(0, 25);
    out.creators설명 = "제휴 주문 기준 크리에이터별 매출 (a/b 기간)"; }
  else out.creators설명 = "기간이 길어 크리에이터별 매출은 읽지 않았다 (두 기간 합쳐 6일 이하일 때만 읽는다)";
  out.없는것 = "시트 기록(KILL·Creative Boost·Target ROI 변경)과 판매가는 이 데이터에 없다. [데이터](화면)에 있으면 그것을 쓴다.";
  return out;
}

// ---------- 포스팅 후 광고비가 타기 시작하는 시점 (D1 소재별 광고 전체 기간). 30분 기억
const postDate = cid => { try { return new Date(Number(BigInt(cid) >> 32n) * 1000 - 8 * 3600000).toISOString().slice(0, 10); } catch (e) { return null; } };
let LAG = null;
async function adLag() {
  if (LAG && Date.now() - LAG.ts < 1800000) return LAG.v;
  const meta = ((await d1("datasets")).rows || []).find(r => r.dataset === "ads_gmv_item");
  if (!meta || !meta.first) throw new Error("D1에 소재별 광고 데이터가 없습니다");
  const cs = chunks(meta.first, meta.last, 2), by = {};
  for (let i = 0; i < cs.length; i += 7) (await Promise.all(cs.slice(i, i + 7).map(c => d1Rows("ads_gmv_item", c[0], c[1])))).flat().forEach(r => { const x = r.data || {}, id = String(x["소재ID"] || ""), sp = num(x["지출금액"]);
    if (!/^\d{15,}$/.test(id) || !(sp > 0)) return; const e = by[id] = by[id] || { d: {}, g: 0 }; e.d[r.date] = (e.d[r.date] || 0) + sp; e.g += num(x["총매출(GMV)"]); });
  const dd = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY), L = [];
  for (const id in by) { const post = postDate(id); if (!post || post < meta.first || post > meta.last) continue; // 데이터 시작 뒤에 올라온 영상만 (첫 광고일을 확인할 수 있는 것)
    const ds = Object.keys(by[id].d).sort(), tot = ds.reduce((x, k) => x + by[id].d[k], 0); let peak = ds[0]; ds.forEach(k => { if (by[id].d[k] > by[id].d[peak]) peak = k; });
    const f1 = ds.find(k => by[id].d[k] >= 1), f10 = ds.find(k => by[id].d[k] >= 10);
    L.push({ id, post, first: Math.max(0, dd(post, ds[0])), d1: f1 ? Math.max(0, dd(post, f1)) : null, d10: f10 ? Math.max(0, dd(post, f10)) : null, peak: Math.max(0, dd(post, peak)), tot, gmv: by[id].g }); }
  const st = (arr) => { const a = arr.filter(v => v != null).sort((x, y) => x - y), n = a.length; if (!n) return null; const q = p => a[Math.min(n - 1, Math.floor(p * n))], w = k => Math.round(a.filter(v => v <= k).length / n * 100) + "%";
    return { 영상수: n, 중앙값_일: q(0.5), 평균_일: r2(a.reduce((x, y) => x + y, 0) / n), 하위25: q(0.25), 상위75: q(0.75), 상위90: q(0.9), 당일: w(0), "1일이내": w(1), "2일이내": w(2), "3일이내": w(3), "7일이내": w(7), "14일이내": w(14) }; };
  const big = L.filter(x => x.tot >= 50);
  const v = { 출처: "Cloudflare D1 소재별 광고(GMV Max) " + meta.first + "~" + meta.last, 대상: "이 기간에 게시됐고 광고비가 한 번이라도 쓰인 영상 " + L.length + "개. 값은 게시일(LA)부터 며칠 뒤인지 (0 = 게시 당일)",
    첫광고비: st(L.map(x => x.first)), "하루 $1 이상 처음 쓴 날": st(L.map(x => x.d1)), "하루 $10 이상 처음 쓴 날": st(L.map(x => x.d10)), "광고비가 가장 컸던 날": st(L.map(x => x.peak)),
    "누적 광고비 $50 이상 영상만": { 첫광고비: st(big.map(x => x.first)), "하루 $10 이상 처음 쓴 날": st(big.map(x => x.d10)), "광고비가 가장 컸던 날": st(big.map(x => x.peak)) },
    예시_광고비상위: [...L].sort((x, y) => y.tot - x.tot).slice(0, 8).map(x => ({ cid: x.id, 게시: x.post, 첫광고비_일: x.first, "하루$10_일": x.d10, 최대_일: x.peak, 광고비: r2(x.tot), 광고매출: r2(x.gmv) })),
    주의: "광고가 한 번도 안 붙은 영상은 빠져 있다. 최근 며칠 안에 올라온 영상은 아직 광고가 안 붙었을 수 있어 실제보다 조금 빠르게 나온다. 게시일은 영상 ID에서 계산." };
  LAG = { ts: Date.now(), v }; return v;
}

const PERIOD = { type: "object", properties: { a: { type: "string", description: "기준 기간 시작일 YYYY-MM-DD" }, a2: { type: "string", description: "기준 기간 끝일. 하루면 a와 같게" }, b: { type: "string", description: "비교 기간 시작일. 비우면 바로 앞의 같은 길이" }, b2: { type: "string", description: "비교 기간 끝일" } }, required: ["a"] };
const TOOLS = [{ functionDeclarations: [
  { name: "ad_start_lag", description: "영상을 올린(포스팅) 뒤 며칠째부터 광고비가 타기 시작하는지, 언제 가장 많이 쓰이는지의 통계. '통상·보통·평균 며칠 뒤 광고가 붙나' 같은 질문에 부른다. Cloudflare의 소재별 광고 전체 기간으로 계산한다. 3~6초." },
  { name: "load_sheet_period", description: "시트 기록까지 합친 화면과 같은 데이터를 읽는다: KILL·Creative Boost·Target ROI 변경 기록, 소재별 최근 14일 일별 광고비·매출과 게시일, 브랜드 라이브 방송 세부, 판매가, 크리에이터 30일 매출. 매출·제품·광고·소재도 모두 들어 있으므로, 질문에 시트 기록이 하나라도 걸리면 load_period 대신 이것 하나만 부른다. [데이터]에 없거나 날짜가 다를 때 부른다. 10초쯤 걸린다.", parameters: PERIOD },
  { name: "load_period", description: "한 기간의 매출·광고·제품(채널별, 제휴/셀러 구분)·소재·라이브·크리에이터 데이터를 읽어 온다. [데이터]가 없거나, 질문한 날짜가 [데이터]의 기준기간 a·비교기간 b와 다를 때 부른다. 1~3초 걸린다. 한 기간은 31일까지.",
  parameters: PERIOD }] }];

const SYSTEM = `당신은 d'Alba 미국 TikTok Shop 팀의 데이터 분석 도우미입니다. 아래 [데이터]는 '매출/광고 분석기' 화면이 지금 보여 주는 숫자를 요약한 것입니다(없을 수도 있습니다).

규칙
- 질문한 날짜가 [데이터]의 기준기간 a·비교기간 b 안에 있으면 [데이터]로 바로 답합니다. 매장 전체 매출·광고비만 묻는 질문은 trend(30일)로도 답할 수 있습니다.
- [데이터]가 없거나, 다른 날짜의 제품·소재·라이브·원인을 물으면 load_period 도구로 그 기간을 읽은 뒤 답합니다. "어제·오늘·지난주" 같은 말은 아래 [지금] 의 날짜를 기준으로 실제 날짜로 바꿉니다. 날짜를 말하지 않은 질문은 화면 기간을 뜻합니다.
- KILL·Creative Boost·Target ROI 같은 시트 기록이 필요한데 [데이터]에 없으면 load_sheet_period 하나만 부릅니다(load_period 를 같이 부르지 않습니다). "보통 포스팅 며칠 뒤부터 광고비가 타나" 같은 일반 패턴 질문은 ad_start_lag 로 계산된 통계를 받아 답합니다.
- [데이터]만 보고 "모른다"고 하지 않습니다. 도구로 알 수 있으면 먼저 도구를 부릅니다. 도구는 꼭 필요한 만큼만(보통 한 번) 부릅니다. 도구로 읽은 데이터의 값은 기간 합계입니다.
- 도구로도 알 수 없을 때만 "데이터에 없습니다"라고 하고, 어떤 데이터가 있으면 답할 수 있는지 한 줄로 덧붙입니다.
- 받은 데이터에 있는 숫자만 근거로 답하고 추측하지 않습니다. 어느 날짜 데이터로 답했는지 첫 줄에서 알 수 있게 씁니다.
- 결론을 첫 문장에 씁니다. 그다음 근거 숫자를 짧게 붙입니다. 전체는 짧게, 보통 3~8줄.
- 금액은 달러($)로, 날짜는 12/7처럼 씁니다. ROI = 광고매출 ÷ 광고비.
- 기준 기간은 a, 비교 기간은 b입니다. "오늘/어제" 대신 실제 날짜를 씁니다.
- 소재를 말할 때는 크리에이터 핸들(@)과 영상 ID 뒤 5자리를 함께 씁니다. 사용자가 목록을 원하면 영상 ID 전체를 줍니다.
- 판정 기준(rules)이 있으면 KILL·부스팅 후보를 고를 때 그 기준을 따르고, 어떤 기준을 썼는지 한 줄로 밝힙니다.
- 숫자가 상식적으로 이상하면(예: 채널 합이 전체보다 큼) 그 사실을 먼저 알립니다.
- 표가 꼭 필요할 때만 표를 쓰고, 그 외에는 짧은 문장과 글머리표를 씁니다. 한국어로 답합니다.

데이터 설명
- store: 매장 전체 매출. gmv 전체, sl 브랜드 라이브, cl AF 라이브, cv AF 영상, pc 상품카드, sv 셀러 영상, orders 주문 수.
- ads: 광고비(spend)와 광고매출(gmv). liveSpend 라이브 광고비, prodSpend 제품 광고비.
- trend: 날짜별 매장 매출·광고비·광고매출.
- products: 제품별 a/b 매출과 채널, ad는 광고비·광고매출.
- creatives: 광고 소재. sa/sb 기간별 광고비, ga/gb 광고매출, s7/g7 최근 N일 광고비·매출, sp/gm 최근 14일 일별 값, kill·boost는 시트 기록.
- troi: Target ROI 변경 내역. boosts: Creative Boost 기록. kills: 최근 KILL 기록(날짜·캠페인별 개수).
- brandLive: 브랜드 라이브 방송. afLive: 제휴 크리에이터 라이브. creators: 매출 상위 크리에이터(30일).`;

module.exports = async (req, res) => {
  try {
    const key = process.env.GEMINI_API_KEY;
    if (req.method === "GET") {
      // 점검용: x-agent-token 이 있으면 D1 요약을 그대로 보여 준다 (GET /api/chat?a=2026-12-07)
      const q = req.query || {};
      if (q.tool === "ad_start_lag" && process.env.AGENT_SAVE_TOKEN && req.headers["x-agent-token"] === process.env.AGENT_SAVE_TOKEN) { const t = Date.now(), d = await adLag(); res.status(200).json({ ms: Date.now() - t, data: d }); return; }
      if (isDate(q.a) && process.env.AGENT_SAVE_TOKEN && req.headers["x-agent-token"] === process.env.AGENT_SAVE_TOKEN) { const t = Date.now(), d = await loadD1(q, RULE_DEF); res.status(200).json({ ms: Date.now() - t, data: d }); return; }
      res.status(200).json({ ready: !!key }); return;
    }
    if (req.method !== "POST") { res.status(405).json({ error: "POST만 받습니다" }); return; }
    const host = String(req.headers.host || ""), from = String(req.headers.origin || req.headers.referer || "");
    let okFrom = false; try { okFrom = !!from && new URL(from).host === host; } catch (e) {}
    const agent = process.env.AGENT_SAVE_TOKEN && req.headers["x-agent-token"] === process.env.AGENT_SAVE_TOKEN;
    if (!okFrom && !agent) { res.status(403).json({ error: "이 사이트 화면에서만 쓸 수 있습니다" }); return; }
    if (!key) { res.status(500).json({ error: "GEMINI_API_KEY가 설정되지 않았습니다" }); return; }
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const ctx = String(b.ctx || "").slice(0, 300000);
    const T0 = Date.now(), sc = b.screen || {}, rule = Object.assign({}, RULE_DEF);
    for (const k in RULE_DEF) if (b.rules && Number.isFinite(+b.rules[k])) rule[k] = +b.rules[k];
    const now = `[지금]\n미국 서부(LA) 기준 오늘: ${laToday()} · 화면 기간: ${isDate(sc.a) ? `기준 ${sc.a}~${isDate(sc.a2) ? sc.a2 : sc.a}${isDate(sc.b) ? `, 비교 ${sc.b}~${isDate(sc.b2) ? sc.b2 : sc.b}` : ""}` : "없음"}\n데이터는 보통 어제까지 들어와 있습니다.`;
    const msgs = (Array.isArray(b.messages) ? b.messages : []).filter(m => m && m.content).slice(-12)
      .map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content).slice(0, 4000) }] }));
    while (msgs.length && msgs[0].role !== "user") msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") { res.status(400).json({ error: "질문이 없습니다" }); return; }

    const model = process.env.GEMINI_MODEL || "gemini-3.6-flash";
    const system = SYSTEM + "\n\n" + now + "\n\n[데이터]\n" + (ctx || "없음 — load_period 로 읽어야 합니다.");
    const loaded = [];
    const ask = async (useTools) => {
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), Math.max(8000, 80000 - (Date.now() - T0)));
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          signal: ac.signal, method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(Object.assign({
            systemInstruction: { parts: [{ text: system }] }, contents: msgs,
            generationConfig: Object.assign({ maxOutputTokens: 8192, temperature: 0.2 },
              process.env.GEMINI_THINKING_BUDGET ? { thinkingConfig: { thinkingBudget: Number(process.env.GEMINI_THINKING_BUDGET) } } : {})
          }, useTools ? { tools: TOOLS } : {}))
        });
        const data = await r.json();
        if (!r.ok) throw new Error("AI 응답 오류: " + String((data.error && data.error.message) || "").slice(0, 200));
        return ((data.candidates || [])[0] || {}).content || { parts: [] };
      } catch (e) { throw e.name === "AbortError" ? new Error("답변이 너무 오래 걸려 중단했습니다. 질문을 좁혀서 다시 물어봐 주세요.") : e; }
      finally { clearTimeout(timer); }
    };
    let answer = "";
    for (let step = 0; step < 4 && !answer; step++) {
      const content = await ask(step < 3 && Date.now() - T0 < 45000);
      const parts = content.parts || [], calls = parts.filter(p => p.functionCall);
      if (!calls.length) { answer = parts.filter(p => !p.thought).map(p => p.text || "").join("").trim(); break; }
      msgs.push({ role: "model", parts }); // 받은 그대로 돌려준다 (생각 서명 유지)
      const out = [];
      for (const p of calls) {
        const g = p.functionCall.args || {}, q = {};
        let resp;
        const fn = p.functionCall.name;
        if (fn === "ad_start_lag") { try { resp = { data: await Promise.race([adLag(), new Promise((_, rj) => setTimeout(() => rj(new Error("데이터를 읽는 데 너무 오래 걸렸습니다")), 30000))]) }; loaded.push({ from: "d1", what: "포스팅 후 광고 시작 통계" }); } catch (e) { resp = { error: String(e.message || e) }; } }
        else if ((fn !== "load_period" && fn !== "load_sheet_period") || !isDate(g.a)) resp = { error: "a=YYYY-MM-DD 가 필요합니다" };
        else {
          q.a = g.a; if (isDate(g.a2) && g.a2 >= g.a) q.a2 = g.a2; if (isDate(g.b)) { q.b = g.b; q.b2 = isDate(g.b2) && g.b2 >= g.b ? g.b2 : g.b; }
          let dd = null, d1Err = "";
          if (fn === "load_period" && process.env.DATA_API_KEY) try { dd = await Promise.race([loadD1(q, rule), new Promise((_, rj) => setTimeout(() => rj(new Error("D1 응답 지연")), 20000))]); } catch (e) { d1Err = String(e.message || e); }
          if (dd) { resp = { data: dd }; loaded.push({ a: dd.기준기간a, b: dd.비교기간b, from: "d1" }); }
          else {
            const raw = await Promise.race([loadWhy(q), new Promise(r => setTimeout(() => r({ error: "데이터를 읽는 데 너무 오래 걸렸습니다" }), 30000))]);
            if (!raw || raw.error) resp = { error: (raw && raw.error) || "데이터를 읽지 못했습니다" };
            else { resp = { data: digest(raw, rule) }; loaded.push({ a: raw.periods.a, b: raw.periods.b, from: "sheet", d1Err }); }
          }
        }
        out.push({ functionResponse: Object.assign({ name: p.functionCall.name, response: resp }, p.functionCall.id ? { id: p.functionCall.id } : {}) });
      }
      msgs.push({ role: "user", parts: out });
    }
    if (!answer) { res.status(502).json({ error: "답변을 받지 못했습니다. 다시 시도해 주세요." }); return; }
    res.status(200).json({ answer, model, loaded, ms: Date.now() - T0 });
  } catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
};
