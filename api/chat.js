// 매출 원인 지도 챗봇. 화면이 이미 읽어 둔 데이터를 요약(ctx)해서 보내면, 그 데이터만 근거로 답한다.
//  POST /api/chat  { ctx?: "<요약 JSON 문자열>", screen?: {a,a2,b,b2}, rules?, messages: [{role: "user"|"assistant", content}] }
//  - ctx(화면 데이터 요약)가 질문한 날짜를 덮지 못하면 AI가 load_period 도구로 그 기간을 직접 읽는다 (/api/why 와 같은 계산, 읽기 전용).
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
  return { 기준기간a: A, 비교기간b: B, 기간일수: R.periods.days, 값: "기간 합계", 광고데이터날짜: R.sparkDates, store: { a: rObj(R.store.a), b: rObj(R.store.b) }, ads: { a: rObj(R.ads.a), b: rObj(R.ads.b) }, trend,
    rules: { ...rule, 설명: RULE_NOTE }, products, creatives, 소재전체수: (R.creatives || []).length,
    troi: (R.troi || []).slice(-40), boosts: (R.boosts || []).filter(b => b.end >= lo).map(b => ({ start: b.start, end: b.end, camp: b.camp, cid: b.cid, by: b.creator || undefined, budget: b.budget || undefined })),
    kills: kc, brandLive: { a: live(BL.a), b: live(BL.b) },
    afLive: (R.afLive || []).slice(0, 15).map(c => ({ h: c.h, a: rObj(c.a), b: rObj(c.b) })),
    creators: (R.topCreators || []).slice(0, 25).map(c => ({ h: c.h, gmv30: c.gmv, video: c.video, live: c.live, last7: c.last7, prev7: c.prev7, posts7: c.posts7, posts30: c.posts30, lastPost: c.lastPost, top: (c.topProducts || []).slice(0, 2).map(t => short(t.name) + " $" + Math.round(t.pay)) })) };
}
const TOOLS = [{ functionDeclarations: [{ name: "load_period", description: "한 기간의 매출·광고·제품·소재·라이브 데이터를 읽어 온다. [데이터]가 없거나, 질문한 날짜가 [데이터]의 기준기간 a·비교기간 b와 다를 때 부른다. 10초쯤 걸린다.",
  parameters: { type: "object", properties: { a: { type: "string", description: "기준 기간 시작일 YYYY-MM-DD" }, a2: { type: "string", description: "기준 기간 끝일. 하루면 a와 같게" }, b: { type: "string", description: "비교 기간 시작일. 비우면 바로 앞의 같은 길이" }, b2: { type: "string", description: "비교 기간 끝일" } }, required: ["a"] } }] }];

const SYSTEM = `당신은 d'Alba 미국 TikTok Shop 팀의 데이터 분석 도우미입니다. 아래 [데이터]는 '매출 원인 지도' 화면이 지금 보여 주는 숫자를 요약한 것입니다(없을 수도 있습니다).

규칙
- 질문한 날짜가 [데이터]의 기준기간 a·비교기간 b 안에 있으면 [데이터]로 바로 답합니다. 매장 전체 매출·광고비만 묻는 질문은 trend(30일)로도 답할 수 있습니다.
- [데이터]가 없거나, 다른 날짜의 제품·소재·라이브·원인을 물으면 load_period 도구로 그 기간을 읽은 뒤 답합니다. "어제·오늘·지난주" 같은 말은 아래 [지금] 의 날짜를 기준으로 실제 날짜로 바꿉니다. 날짜를 말하지 않은 질문은 화면 기간을 뜻합니다.
- 도구는 한 질문에 한 번이면 충분합니다. 도구로 읽은 데이터의 값은 기간 합계입니다.
- 받은 데이터에 있는 숫자만 근거로 답합니다. 데이터에 없는 것은 "데이터에 없습니다"라고 말하고 추측하지 않습니다. 어느 날짜 데이터로 답했는지 첫 줄에서 알 수 있게 씁니다.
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
    if (req.method === "GET") { res.status(200).json({ ready: !!key }); return; }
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
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), Math.max(5000, 56000 - (Date.now() - T0)));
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
    for (let step = 0; step < 3 && !answer; step++) {
      const content = await ask(step < 2 && Date.now() - T0 < 30000);
      const parts = content.parts || [], calls = parts.filter(p => p.functionCall);
      if (!calls.length) { answer = parts.filter(p => !p.thought).map(p => p.text || "").join("").trim(); break; }
      msgs.push({ role: "model", parts }); // 받은 그대로 돌려준다 (생각 서명 유지)
      const out = [];
      for (const p of calls) {
        const g = p.functionCall.args || {}, q = {};
        let resp;
        if (p.functionCall.name !== "load_period" || !isDate(g.a)) resp = { error: "a=YYYY-MM-DD 가 필요합니다" };
        else {
          q.a = g.a; if (isDate(g.a2) && g.a2 >= g.a) q.a2 = g.a2; if (isDate(g.b)) { q.b = g.b; q.b2 = isDate(g.b2) && g.b2 >= g.b ? g.b2 : g.b; }
          const raw = await Promise.race([loadWhy(q), new Promise(r => setTimeout(() => r({ error: "데이터를 읽는 데 너무 오래 걸렸습니다" }), 30000))]);
          if (!raw || raw.error) resp = { error: (raw && raw.error) || "데이터를 읽지 못했습니다" };
          else { resp = { data: digest(raw, rule) }; loaded.push({ a: raw.periods.a, b: raw.periods.b }); }
        }
        out.push({ functionResponse: Object.assign({ name: p.functionCall.name, response: resp }, p.functionCall.id ? { id: p.functionCall.id } : {}) });
      }
      msgs.push({ role: "user", parts: out });
    }
    if (!answer) { res.status(502).json({ error: "답변을 받지 못했습니다. 다시 시도해 주세요." }); return; }
    res.status(200).json({ answer, model, loaded, ms: Date.now() - T0 });
  } catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
};
