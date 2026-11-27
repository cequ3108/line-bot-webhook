const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = process.env.PORT || 3000;
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || "";
const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || "";
const MEDIA_TMP_DIR = path.join(os.tmpdir(), "line-media");

/**
 * 之後要修改 Bot 的回覆邏輯，只要改這裡的 buildReply 函式即可！
 * @param {object} event LINE Webhook Event Object
 * @returns {Array<object>|null} 要回覆的 LINE message 陣列，回傳 null 代表不回覆
 */
function buildReply(event) {
  if (event.type !== "message") {
    return null;
  }

  const msg = event.message;
  if (msg.type === "text") {
    const text = (msg.text || "").trim();
    return [
      {
        type: "text",
        text: `已收到你的訊息：${text}`,
      },
    ];
  }

  return [
    {
      type: "text",
      text: `已收到你傳送的 ${msg.type} 訊息！`,
    },
  ];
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

async function replyToLine(replyToken, messages) {
  if (!CHANNEL_ACCESS_TOKEN || !replyToken || !messages || messages.length === 0) {
    return;
  }
  const res = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: messages.slice(0, 5),
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    console.error("LINE reply error:", res.status, errText);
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

  const tasks = [];

  if (event.type === "message" && msg && (msg.type === "image" || msg.type === "video")) {
    tasks.push(downloadLineMedia(msg.id, msg.type, sourceLabel));
  }

  const replyMessages = buildReply(event);
  if (replyMessages && event.replyToken) {
    tasks.push(replyToLine(event.replyToken, replyMessages));
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("LINE Bot webhook is running.");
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

server.listen(PORT, () => {
  console.log(`LINE Bot webhook server listening on port ${PORT}`);
});
