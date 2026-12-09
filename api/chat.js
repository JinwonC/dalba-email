// 매출 원인 지도 챗봇. 화면이 이미 읽어 둔 데이터를 요약(ctx)해서 보내면, 그 데이터만 근거로 답한다.
//  POST /api/chat  { ctx: "<요약 JSON 문자열>", messages: [{role: "user"|"assistant", content}] }
//  GET  /api/chat  → { ready }  (키가 설정돼 있는지)
//  - 이 사이트 화면에서 보낸 요청만 받는다 (Origin 확인). 시트·D1을 직접 읽지 않으므로 빠르고, 쓰기 권한도 없다.
//  환경변수: ANTHROPIC_API_KEY 가 있으면 Claude로 답한다 (CHAT_MODEL 로 모델 변경 가능).
//            없으면 GEMINI_API_KEY 로 답한다 (GEMINI_MODEL 선택). 둘 중 하나는 있어야 한다.
const SDK = require("@anthropic-ai/sdk");
const Anthropic = SDK.Anthropic || SDK.default || SDK;
const SYSTEM = `당신은 d'Alba 미국 TikTok Shop 팀의 데이터 분석 도우미입니다. 아래 [데이터]는 '매출 원인 지도' 화면이 지금 보여 주는 숫자를 요약한 것입니다.

규칙
- [데이터]에 있는 숫자만 근거로 답합니다. 데이터에 없는 것은 "이 화면 데이터에는 없습니다"라고 말하고 추측하지 않습니다.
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
    const key = process.env.GEMINI_API_KEY, antKey = process.env.ANTHROPIC_API_KEY;
    if (req.method === "GET") { res.status(200).json({ ready: !!(key || antKey), provider: antKey ? "claude" : key ? "gemini" : null }); return; }
    if (req.method !== "POST") { res.status(405).json({ error: "POST만 받습니다" }); return; }
    const host = String(req.headers.host || ""), from = String(req.headers.origin || req.headers.referer || "");
    let okFrom = false; try { okFrom = !!from && new URL(from).host === host; } catch (e) {}
    const agent = process.env.AGENT_SAVE_TOKEN && req.headers["x-agent-token"] === process.env.AGENT_SAVE_TOKEN;
    if (!okFrom && !agent) { res.status(403).json({ error: "이 사이트 화면에서만 쓸 수 있습니다" }); return; }
    if (!key && !antKey) { res.status(500).json({ error: "ANTHROPIC_API_KEY 또는 GEMINI_API_KEY가 설정되지 않았습니다" }); return; }
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const ctx = String(b.ctx || "").slice(0, 300000);
    const msgs = (Array.isArray(b.messages) ? b.messages : []).filter(m => m && m.content).slice(-12)
      .map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content).slice(0, 4000) }] }));
    while (msgs.length && msgs[0].role !== "user") msgs.shift();
    if (!ctx || !msgs.length || msgs[msgs.length - 1].role !== "user") { res.status(400).json({ error: "질문이 없습니다" }); return; }

    if (antKey) {
      // 규칙과 화면 데이터를 system에 두고 캐시한다: 같은 화면에서 이어 묻는 동안은 데이터가 같아서 다음 질문이 싸고 빠르다.
      const client = new Anthropic({ timeout: 50000, maxRetries: 0 });
      let out;
      try {
        out = await client.beta.messages.create({
          model: process.env.CHAT_MODEL || "claude-opus-5-5", max_tokens: 4000,
          betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
          output_config: { effort: "low" },
          system: [{ type: "text", text: SYSTEM }, { type: "text", text: "[데이터]\n" + ctx, cache_control: { type: "ephemeral" } }],
          messages: msgs.map(m => ({ role: m.role === "model" ? "assistant" : "user", content: m.parts[0].text }))
        });
      } catch (e) {
        const st = e && e.status;
        console.error("chat error", st, e && e.message);
        const msg = st === 401 ? "API 키가 올바르지 않습니다. Vercel의 ANTHROPIC_API_KEY를 확인해 주세요."
          : st === 429 ? "지금 요청이 많습니다. 잠시 뒤에 다시 물어봐 주세요."
          : /timed? ?out|abort/i.test(String(e && e.message)) ? "답변이 너무 오래 걸려 중단했습니다. 질문을 좁혀서 다시 물어봐 주세요."
          : "AI 응답 오류" + (st ? " (" + st + ")" : "") + ". 잠시 뒤에 다시 시도해 주세요.";
        res.status(st === 429 ? 429 : 502).json({ error: msg }); return;
      }
      if (out.stop_reason === "refusal") { res.status(200).json({ answer: "이 질문에는 답하기 어렵습니다. 다르게 물어봐 주세요.", model: out.model }); return; }
      let text = (out.content || []).filter(c => c.type === "text").map(c => c.text).join("").trim();
      if (!text) { res.status(502).json({ error: "답변을 받지 못했습니다. 다시 시도해 주세요." }); return; }
      if (out.stop_reason === "max_tokens") text += "\n\n(답이 길어서 여기서 끊겼습니다. 이어서 물어봐 주세요.)";
      res.status(200).json({ answer: text, model: out.model }); return;
    }

    const model = process.env.GEMINI_MODEL || "gemini-3.6-flash";
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 50000);
    let r, data;
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        signal: ac.signal, method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM + "\n\n[데이터]\n" + ctx }] },
          contents: msgs,
          generationConfig: Object.assign({ maxOutputTokens: 8192, temperature: 0.2 },
            process.env.GEMINI_THINKING_BUDGET ? { thinkingConfig: { thinkingBudget: Number(process.env.GEMINI_THINKING_BUDGET) } } : {})
        })
      });
      data = await r.json();
    } catch (e) { res.status(504).json({ error: e.name === "AbortError" ? "답변이 너무 오래 걸려 중단했습니다. 질문을 좁혀서 다시 물어봐 주세요." : String(e.message || e) }); return; }
    finally { clearTimeout(timer); }
    if (!r.ok) { res.status(502).json({ error: "AI 응답 오류: " + String((data.error && data.error.message) || "").slice(0, 200) }); return; }
    const answer = (((data.candidates || [])[0] || {}).content || {}).parts ? data.candidates[0].content.parts.filter(p => !p.thought).map(p => p.text || "").join("").trim() : "";
    if (!answer) { res.status(502).json({ error: "답변을 받지 못했습니다. 다시 시도해 주세요." }); return; }
    res.status(200).json({ answer, model });
  } catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
};
