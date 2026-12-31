# threadsjiexi

## Threads 解析下载

Cloudflare Pages 托管静态页面，Pages Functions 提供自研 Threads 解析接口（无需第三方付费接口）。仅供保存自己或已获许可的公开作品。

- 支持 `threads.com` 与 `threads.net` 规范链接（`/@user/post/CODE`）、`/t/CODE` 短链和 `/share/TOKEN` 分享链，支持直接粘贴分享文字，也可在页面地址后加 `#url=` 和编码后的 Threads 链接预填。
- 支持单个视频（MP4 + 封面）、单张图片、多图/视频轮播（Carousel），通过 Worker 签名代理 `/api/file/:token` 稳定下载。
- 界面沿用同系列解析站布局（含洛茜/可露希尔/深色/浅色皮肤、本机历史、在线对话、Turnstile 人机验证与每日额度控制）。

### 环境变量与机密

- `THREADS_FILE_SECRET`（Secret）：用于签名 `/api/file/:token` 下载链接的随机密钥。
- `TURNSTILE_SITE_KEY`（Var/Secret）与 `TURNSTILE_SECRET_KEY`（Secret）：Cloudflare Turnstile 人机验证（fail-closed，两者齐备后开放解析）。
- `DAILY_SITE_LIMIT`（Var，默认 `500`）：全站每日解析上限。
- D1 绑定 `PARSE_DB` 用于额度和解析记录，R2 绑定 `FEEDBACK_BUCKET` 用于反馈附件。
- D1 在同一事务内检查并预留名额，成功后按准入时的北京时间日期结算。解析失败退还对应的站点名额，保留 60 秒冷却。重复结算或退回不会重复记账。

### 本地检查

使用 Node.js 24 执行 `npm ci` 和 `npm test`。并发测试使用本地 Miniflare D1 和内存 SQLite。执行 `npm run build` 生成带有 Pages 项目配置的函数包，部署时使用 `npm run deploy`。
