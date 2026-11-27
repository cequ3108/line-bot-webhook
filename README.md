# LINE Bot Webhook (Node.js)

零相依套件的 Node.js LINE Messaging API Webhook 服務，可直接部署於 Render 免費方案。

預設為**純記錄模式**（只記錄文字、連結與媒體，不呼叫模型、也不回覆）。將 `ENABLE_REPLY` 設為 `true` 後才會啟用 Gemini Flash 自動回覆。

## 環境變數

### LINE
- `LINE_CHANNEL_SECRET`：LINE Developers Console → Basic settings → Channel secret
- `LINE_CHANNEL_ACCESS_TOKEN`：LINE Developers Console → Messaging API → Channel access token

### 回覆開關與 Gemini
- `ENABLE_REPLY`：是否開啟自動回覆。預設 `false`（純記錄模式）。只有設為 `true` 時才會呼叫 Gemini 並使用 LINE Reply API。
- `GEMINI_API_KEY`：Google AI Studio / Gemini API 金鑰。啟動時與 `/health` 會驗證金鑰，但**絕不會把金鑰寫進 log 或健康檢查回應**。
- `GEMINI_MODEL`：（可選）指定模型名稱。未設定時，會從 API 模型清單自動挑選可用且支援 `generateContent` 的 Flash 模型（優先 `gemini-3.8-flash`、`gemini-3.6-flash`、`gemini-2.5-flash`、`gemini-2.0-flash`）。

### 每日速率限制
- `GEMINI_DAILY_LIMIT`：每日 Gemini 呼叫上限，預設 `10000`（對應 Flash 每日 10,000 次）。
- `GEMINI_LIMIT_RATIO`：自動降級比例，預設 `0.8`。實際閾值為 `Math.floor(GEMINI_DAILY_LIMIT * GEMINI_LIMIT_RATIO)`，預設即 `8000`。

計數以 Google AI Studio 額度重置時區 `America/Los_Angeles` 的日期（`YYYY-MM-DD`）為重置鍵。每次實際發起 Gemini `generateContent` 才會 `+1`。當當日用量達到閾值時，自動切回純記錄模式，不再呼叫 Gemini 或 LINE Reply API，並在 log 標註；日期切換（額度重置）後會自動歸零並恢復回覆功能（前提是 `ENABLE_REPLY=true`）。此計數存在行程記憶體中，服務重新啟動後會歸零。

## System Prompt
回覆時會讀取同目錄的 `system-prompt.md`，作為 Gemini 的 `systemInstruction`（含個資保護、固定回覆句、口語語氣與虎尾交通背景）。此檔案會進入 Git 儲庫，內容不可包含管理員／建置者的真實姓名或其他個資。

## 健康檢查
`GET /` 與 `GET /health` 回傳 JSON，包含目前模式（`log-only` / `reply` / `log-only (rate-limited)`）、System Prompt 是否已載入、Gemini 金鑰驗證狀態（不含金鑰本身），以及當日速率限制用量。

## 修改回覆邏輯
System Prompt 請編輯 `system-prompt.md`。程式行為請編輯 `index.js`。Push 到 GitHub 的 `main` 分支後，Render 會自動重新部署。
