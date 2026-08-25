const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

// base64 문자열 길이 상한(대략 원본 이미지 6MB 기준 여유치) — 남용/과금 리스크 최소화
const MAX_BASE64_LENGTH = 8_000_000;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    pairs: {
      type: "array",
      items: {
        type: "object",
        properties: {
          word: { type: "string" },
          meaning: { type: "string" }
        },
        required: ["word", "meaning"],
        additionalProperties: false
      }
    },
    suggestedTitle: { type: ["string", "null"] }
  },
  required: ["pairs", "suggestedTitle"],
  additionalProperties: false
};

const PROMPT = `이 사진은 초등학생용 영어 단어장/학습지다.
사진에서 영어 단어와 한글 뜻을 모두 추출하라.
- 뜻이 여러 개면 "/"로 구분해 하나의 문자열로 합친다.
- 번호, 품사, 예문, 예문 해석은 무시한다.
- 표에 나온 순서 그대로 반환한다.
- 글자가 불확실하면 최선을 다해 읽되 지어내지 말고, 정말 판독 불가능하면 빈 문자열로 남긴다.
사진에 "Day 12", "Unit 3", "Lesson 5"처럼 회차/단원 번호가 보이면 suggestedTitle에 그 표기 그대로 담고,
없으면 suggestedTitle을 null로 한다.`;

exports.extractWordsFromImage = onCall(
  { region: "asia-northeast3", secrets: [OPENAI_API_KEY] },
  async (request) => {
    const imageBase64 = request.data?.imageBase64;
    if (typeof imageBase64 !== "string" || imageBase64.length === 0) {
      throw new HttpsError("invalid-argument", "imageBase64가 필요합니다.");
    }
    if (imageBase64.length > MAX_BASE64_LENGTH) {
      throw new HttpsError("invalid-argument", "이미지가 너무 큽니다.");
    }

    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${OPENAI_API_KEY.value()}`
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: PROMPT },
              { type: "input_image", image_url: `data:image/jpeg;base64,${imageBase64}` }
            ]
          }
        ],
        text: {
          format: {
            type: "json_schema",
            name: "word_extraction",
            schema: RESPONSE_SCHEMA,
            strict: true
          }
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      logger.error("OpenAI API error", { status: response.status, body: errText });
      throw new HttpsError("internal", "OpenAI 호출에 실패했습니다.");
    }

    const data = await response.json();
    // NOTE: 응답 구조는 실제 키로 1회 테스트 호출 후 검증 필요(지식 컷오프 이후 스펙이 바뀌었을 수 있음).
    // 구조가 다르면 아래 outputText 추출부만 맞춰 수정하면 된다.
    const outputText =
      data.output_text ??
      data.output?.find((o) => o.type === "message")?.content?.find((c) => c.type === "output_text")?.text;

    if (!outputText) {
      logger.error("Unexpected OpenAI response shape", { data });
      throw new HttpsError("internal", "OpenAI 응답을 해석할 수 없습니다.");
    }

    let parsed;
    try {
      parsed = JSON.parse(outputText);
    } catch (e) {
      logger.error("Failed to parse OpenAI JSON output", { outputText });
      throw new HttpsError("internal", "OpenAI 응답이 JSON 형식이 아닙니다.");
    }

    return {
      pairs: Array.isArray(parsed.pairs) ? parsed.pairs : [],
      suggestedTitle: parsed.suggestedTitle ?? null
    };
  }
);
