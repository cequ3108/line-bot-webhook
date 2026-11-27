# LINE Bot Webhook (Node.js)

零相依套件的 Node.js LINE Messaging API Webhook 服務，可直接部署於 Render 免費方案。

## 環境變數
- `LINE_CHANNEL_SECRET`：LINE Developers Console → Basic settings → Channel secret
- `LINE_CHANNEL_ACCESS_TOKEN`：LINE Developers Console → Messaging API → Channel access token

## 修改回覆邏輯
直接編輯 `index.js` 中的 `buildReply(event)` 函式，push 到 GitHub 後 Render 會自動重新部署。
