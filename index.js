const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || "";
const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || "";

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
    // 範例回覆邏輯：收到文字就回覆確認
    return [
      {
        type: "text",
        text: `已收到你的訊息：${text}`,
      },
    ];
  }

  // 非文字訊息（圖片、影片、檔案、貼圖等）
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
          console.log(
            "Received event:",
            event.type,
            event.source?.type,
            event.source?.groupId || event.source?.userId || ""
          );
          const replyMessages = buildReply(event);
          if (replyMessages && event.replyToken) {
            await replyToLine(event.replyToken, replyMessages);
          }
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
