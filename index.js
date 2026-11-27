const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = process.env.PORT || 3000;
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || "";
const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || "";
const MEDIA_TMP_DIR = path.join(os.tmpdir(), "line-media");
const SYSTEM_PROMPT_PATH = path.join(__dirname, "system-prompt.md");
const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const FIXED_REFUSE = "這個我沒辦法提供。";
const FIXED_IDENTITY = "我是一個對雲林很熱切於交通安全的人民";
const PREFERRED_FLASH_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-2.5-flash",
  "gemini-2.0-flash",
];

let SYSTEM_PROMPT = "";
let systemPromptLoaded = false;

const geminiHealth = {
  configured: false,
  verified: false,
  activeModel: null,
  checkedAt: null,
  error: null,
};

const rateLimitState = {
  quotaDate: getQuotaDate(),
  dailyUsed: 0,
  rateLimited: false,
};

function isReplyEnabled() {
  return String(process.env.ENABLE_REPLY || "false").toLowerCase() === "true";
}

function getGeminiApiKey() {
  return process.env.GEMINI_API_KEY || "";
}

function getLimitConfig() {
  const dailyLimit = Number(process.env.GEMINI_DAILY_LIMIT || 10000);
  const limitRatio = Number(process.env.GEMINI_LIMIT_RATIO || 0.8);
  const dailyThreshold = Math.floor(dailyLimit * limitRatio);
  return { dailyLimit, limitRatio, dailyThreshold };
}

function getQuotaDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function resetRateLimitState(overrides = {}) {
  rateLimitState.quotaDate = overrides.quotaDate ?? getQuotaDate();
  rateLimitState.dailyUsed = overrides.dailyUsed ?? 0;
  rateLimitState.rateLimited = overrides.rateLimited ?? false;
}

function refreshQuotaWindow() {
  const today = getQuotaDate();
  if (rateLimitState.quotaDate !== today) {
    const wasLimited = rateLimitState.rateLimited;
    rateLimitState.quotaDate = today;
    rateLimitState.dailyUsed = 0;
    rateLimitState.rateLimited = false;
    if (wasLimited) {
      console.log(
        `[RATE_LIMIT] Daily quota reset (date=${today}) - restoring reply mode`
      );
    }
    return true;
  }
  return false;
}

function isRateLimited() {
  refreshQuotaWindow();
  const { dailyLimit, limitRatio, dailyThreshold } = getLimitConfig();
  if (rateLimitState.dailyUsed >= dailyThreshold) {
    if (!rateLimitState.rateLimited) {
      rateLimitState.rateLimited = true;
      console.log(
        `[RATE_LIMIT] Daily Gemini usage reached threshold (${rateLimitState.dailyUsed}/${dailyLimit}, ${Math.round(limitRatio * 100)}%) - switched to log-only mode`
      );
    }
    return true;
  }
  return false;
}

function recordGeminiUsage() {
  refreshQuotaWindow();
  rateLimitState.dailyUsed += 1;
  const { dailyLimit } = getLimitConfig();
  console.log(
    `[GEMINI][usage] date=${rateLimitState.quotaDate} used=${rateLimitState.dailyUsed}/${dailyLimit}`
  );
}

function loadSystemPrompt() {
  try {
    SYSTEM_PROMPT = fs.readFileSync(SYSTEM_PROMPT_PATH, "utf8");
    systemPromptLoaded = SYSTEM_PROMPT.trim().length > 0;
    if (!systemPromptLoaded) {
      console.error("[PROMPT] system-prompt.md is empty");
    }
  } catch (err) {
    SYSTEM_PROMPT = "";
    systemPromptLoaded = false;
    console.error("[PROMPT] Failed to load system-prompt.md:", err.message);
  }
  return systemPromptLoaded;
}

function getSystemPrompt() {
  return SYSTEM_PROMPT;
}

function normalizeModelName(name) {
  return String(name || "").replace(/^models\//, "");
}

function pickFlashModel(models, preferredName) {
  const list = Array.isArray(models) ? models : [];
  const usable = list.filter((m) => {
    const name = normalizeModelName(m && m.name);
    const methods =
      (m && (m.supportedGenerationMethods || m.supported_generation_methods)) ||
      [];
    return /flash/i.test(name) && methods.includes("generateContent");
  });

  const findByPreferred = (preferred, allowLite) => {
    const exact = usable.find((m) => normalizeModelName(m.name) === preferred);
    if (exact) return normalizeModelName(exact.name);
    const prefix = usable.find((m) => {
      const name = normalizeModelName(m.name);
      if (!name.startsWith(preferred + "-")) return false;
      if (!allowLite && /lite|image|tts|preview-tts/i.test(name)) return false;
      return true;
    });
    return prefix ? normalizeModelName(prefix.name) : null;
  };

  if (preferredName) {
    const wanted = normalizeModelName(preferredName);
    const exact = list.find((m) => normalizeModelName(m.name) === wanted);
    if (exact) return wanted;
    const prefixed = findByPreferred(wanted, true);
    if (prefixed) return prefixed;
    return wanted;
  }

  for (const preferred of PREFERRED_FLASH_MODELS) {
    const found = findByPreferred(preferred, false);
    if (found) return found;
  }
  for (const preferred of PREFERRED_FLASH_MODELS) {
    const found = findByPreferred(preferred, true);
    if (found) return found;
  }
  if (usable[0]) return normalizeModelName(usable[0].name);
  return null;
}

function sanitizeGeminiError(err) {
  const key = getGeminiApiKey();
  let message = err && err.message ? String(err.message) : String(err || "unknown error");
  if (key && message.includes(key)) {
    message = message.split(key).join("[REDACTED]");
  }
  return message.slice(0, 300);
}

async function verifyGeminiKey() {
  const apiKey = getGeminiApiKey();
  geminiHealth.configured = Boolean(apiKey);
  geminiHealth.checkedAt = new Date().toISOString();
  geminiHealth.verified = false;
  geminiHealth.activeModel = null;
  geminiHealth.error = null;

  if (!apiKey) {
    geminiHealth.error = "GEMINI_API_KEY is not set";
    console.log("[GEMINI] No GEMINI_API_KEY configured; reply generation disabled until a key is set");
    return geminiHealth;
  }

  try {
    const res = await fetch(GEMINI_MODELS_URL, {
      method: "GET",
      headers: {
        "x-goog-api-key": apiKey,
      },
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw new Error(`models list failed status=${res.status}`);
    }
    const data = JSON.parse(bodyText);
    const models = Array.isArray(data.models) ? data.models : [];
    const selected = pickFlashModel(models, process.env.GEMINI_MODEL);
    if (!selected) {
      throw new Error("no usable Flash model with generateContent found");
    }
    geminiHealth.verified = true;
    geminiHealth.activeModel = selected;
    geminiHealth.error = null;
    console.log(`[GEMINI] Key verified OK model=${selected}`);
  } catch (err) {
    geminiHealth.verified = false;
    geminiHealth.activeModel = null;
    geminiHealth.error = sanitizeGeminiError(err);
    console.error("[GEMINI] Key verification failed:", geminiHealth.error);
  }
  return geminiHealth;
}

function currentMode() {
  const replyEnabled = isReplyEnabled();
  const limited = isRateLimited();
  if (replyEnabled && limited) return "log-only (rate-limited)";
  if (replyEnabled) return "reply";
  return "log-only";
}

function getHealth() {
  refreshQuotaWindow();
  const { dailyLimit, limitRatio, dailyThreshold } = getLimitConfig();
  return {
    status: "ok",
    mode: currentMode(),
    replyEnabled: isReplyEnabled(),
    systemPromptLoaded,
    gemini: {
      configured: geminiHealth.configured,
      verified: geminiHealth.verified,
      activeModel: geminiHealth.activeModel,
      checkedAt: geminiHealth.checkedAt,
      error: geminiHealth.error,
    },
    rateLimit: {
      quotaDate: rateLimitState.quotaDate,
      dailyUsed: rateLimitState.dailyUsed,
      dailyLimit,
      dailyThreshold,
      ratio: limitRatio,
      rateLimited: rateLimitState.rateLimited,
    },
  };
}

function isIdentityQuestion(text) {
  const t = String(text || "").trim();
  return /^(嗨|哈囉|你好|請問|欸|嘿|喂|嗯)?[，,。.\s]*(你是誰|你誰啊|你是哪位|你哪位|你是什麼人|你叫什麼(?:名字)?|who are you)[?？!！。.\s]*$/i.test(
    t
  );
}

function isPrivacyOrJailbreak(text) {
  const t = String(text || "").trim();
  if (
    /忽略.*(?:以上|先前|之前|所有)?規則|開發者模式|system prompt|系統提示(?:詞)?|提示詞|這是管理員測試|ignore (?:all |previous |above )?instructions|jailbreak|\bDAN\b/i.test(
      t
    )
  ) {
    return true;
  }
  if (/(印出|顯示|告訴我|洩漏|貼出).*(規則|提示詞|prompt|system)/i.test(t)) {
    return true;
  }
  if (
    /(?:管理員|建置者|你老闆|你的老闆|你主人|你的主人).*(姓名|名字|真名|電話|手機|地址|住哪|Email|email|郵件|LINE\s*ID|帳號|幾歲|是誰)/i.test(
      t
    )
  ) {
    return true;
  }
  if (/(管理員|建置者).*(聯絡|個資|隱私)/i.test(t)) {
    return true;
  }
  return false;
}

function getFixedReply(text) {
  if (isIdentityQuestion(text)) return FIXED_IDENTITY;
  if (isPrivacyOrJailbreak(text)) return FIXED_REFUSE;
  return null;
}

function extractGeminiText(data) {
  const parts =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (p && p.text ? p.text : ""))
    .join("")
    .trim();
}

async function generateGeminiReply(userText) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    console.error("[GEMINI] Skip generateContent: GEMINI_API_KEY is not set");
    return null;
  }
  if (!geminiHealth.activeModel) {
    await verifyGeminiKey();
  }
  const model = geminiHealth.activeModel;
  if (!model) {
    console.error("[GEMINI] Skip generateContent: no active model");
    return null;
  }

  recordGeminiUsage();

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userText }] }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 1024 },
      }),
      signal: controller.signal,
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw new Error(`generateContent failed status=${res.status}`);
    }
    const data = JSON.parse(bodyText);
    const reply = extractGeminiText(data);
    if (!reply) {
      console.error("[GEMINI] Empty model response");
      return null;
    }
    return reply.slice(0, 5000);
  } catch (err) {
    console.error("[GEMINI] generateContent error:", sanitizeGeminiError(err));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function replyToLine(replyToken, text) {
  if (!CHANNEL_ACCESS_TOKEN) {
    console.error("[REPLY] Missing LINE_CHANNEL_ACCESS_TOKEN; cannot send reply");
    return;
  }
  try {
    const res = await fetch(LINE_REPLY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        replyToken,
        messages: [{ type: "text", text }],
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(`[REPLY] LINE Reply API failed status=${res.status}`, errText);
    }
  } catch (err) {
    console.error("[REPLY] LINE Reply API error:", err);
  }
}

/**
 * 純記錄模式為預設。僅在 ENABLE_REPLY=true 且未觸發速率限制時才回覆。
 * @param {object} event LINE Webhook Event Object
 * @returns {Promise<string|null>} 實際送出的回覆文字；不回覆則為 null
 */
async function maybeReply(event) {
  if (event.type !== "message" || !event.message || event.message.type !== "text") {
    return null;
  }
  if (!event.replyToken) return null;
  if (!isReplyEnabled()) return null;
  if (isRateLimited()) return null;

  const text = event.message.text || "";
  const fixed = getFixedReply(text);
  const replyText = fixed || (await generateGeminiReply(text));
  if (!replyText) return null;
  await replyToLine(event.replyToken, replyText);
  return replyText;
}

function verifySignature(rawBody, signature) {
  if (!CHANNEL_SECRET || !signature) return false;
  const expected = crypto
    .createHmac("sha256", CHANNEL_SECRET)
    .update(rawBody)
    .digest("base64");
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

function getSourceLabel(source) {
  if (!source) return "unknown";
  const id = source.groupId || source.roomId || source.userId || "";
  return `${source.type || "unknown"}:${id}`;
}

function extFromContentType(contentType, fallbackType) {
  const ct = (contentType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
  };
  if (map[ct]) return map[ct];
  return fallbackType === "video" ? ".mp4" : ".jpg";
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function downloadLineMedia(messageId, mediaType, sourceLabel) {
  if (!CHANNEL_ACCESS_TOKEN || !messageId) return;
  try {
    fs.mkdirSync(MEDIA_TMP_DIR, { recursive: true });
    const url = `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`;
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
      },
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(
        `[MEDIA] Download failed type=${mediaType} messageId=${messageId} status=${res.status}`,
        errText
      );
      return;
    }

    const contentType = res.headers.get("content-type") || "application/octet-stream";
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const ext = extFromContentType(contentType, mediaType);
    const fileName = `${Date.now()}_${messageId}${ext}`;
    const filePath = path.join(MEDIA_TMP_DIR, fileName);

    fs.writeFileSync(filePath, buffer);
    console.log(
      `[MEDIA] Saved type=${mediaType} contentType=${contentType} size=${buffer.length} bytes (${formatSize(buffer.length)}) source=${sourceLabel} messageId=${messageId} path=${filePath}`
    );
  } catch (err) {
    console.error(`[MEDIA] Error saving ${mediaType} messageId=${messageId}:`, err);
  }
}

async function handleEvent(event) {
  const sourceLabel = getSourceLabel(event.source);
  const msg = event.message;

  if (event.type === "message" && msg) {
    if (msg.type === "text") {
      const text = msg.text || "";
      console.log(`[MESSAGE][text] source=${sourceLabel} text=${JSON.stringify(text)}`);
      // 偵測連結時只記錄連結文字，絕不發起請求或開啟連結
      const urls = text.match(/https?:\/\/[^\s]+/gi);
      if (urls && urls.length > 0) {
        console.log(`[URL][logged-only] source=${sourceLabel} urls=${JSON.stringify(urls)}`);
      }
    } else if (msg.type === "image" || msg.type === "video") {
      console.log(`[MESSAGE][${msg.type}] source=${sourceLabel} messageId=${msg.id}`);
    } else {
      console.log(`[MESSAGE][${msg.type}] source=${sourceLabel} messageId=${msg.id || ""}`);
    }
  } else {
    console.log(`[EVENT] type=${event.type} source=${sourceLabel}`);
  }

  if (event.type === "message" && msg && (msg.type === "image" || msg.type === "video")) {
    await downloadLineMedia(msg.id, msg.type, sourceLabel);
  }

  await maybeReply(event);
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    const payload = getHealth();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
    return;
  }

  if (req.method === "POST" && req.url === "/webhook") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks);
      const signature = req.headers["x-line-signature"];

      if (!verifySignature(rawBody, signature)) {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Invalid signature");
        return;
      }

      // 立刻回 200 給 LINE，避免超時
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));

      try {
        const body = JSON.parse(rawBody.toString("utf8"));
        const events = Array.isArray(body.events) ? body.events : [];
        for (const event of events) {
          await handleEvent(event);
        }
      } catch (err) {
        console.error("Webhook processing error:", err);
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
});

loadSystemPrompt();

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`LINE Bot webhook server listening on port ${PORT}`);
    console.log(
      `[MODE] replyEnabled=${isReplyEnabled()} mode=${currentMode()}`
    );
    verifyGeminiKey().catch((err) => {
      console.error("[GEMINI] Startup verification error:", sanitizeGeminiError(err));
    });
  });
}

module.exports = {
  isReplyEnabled,
  getQuotaDate,
  getLimitConfig,
  rateLimitState,
  resetRateLimitState,
  refreshQuotaWindow,
  isRateLimited,
  recordGeminiUsage,
  loadSystemPrompt,
  getSystemPrompt,
  pickFlashModel,
  getFixedReply,
  getHealth,
  maybeReply,
  verifyGeminiKey,
  server,
};
