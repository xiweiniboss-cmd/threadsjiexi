# threadsjiexi

## Threads 解析下载

Cloudflare Worker 托管静态页面和自研 Threads 解析接口（无需第三方付费接口）。仅供保存自己或已获许可的公开作品。

- 支持 `threads.com` 与 `threads.net` 规范链接（`/@user/post/CODE`）、`/t/CODE` 短链和 `/share/TOKEN` 分享链，支持直接粘贴分享文字，也可在页面地址后加 `#url=` 和编码后的 Threads 链接预填。
- 支持单个视频（MP4 + 封面）、单张图片、多图/视频轮播（Carousel），通过 Worker 签名代理 `/api/file/:token` 稳定下载。
- 界面沿用同系列解析站布局（含洛茜/可露希尔/深色/浅色皮肤、本机历史、在线对话、Turnstile 人机验证与每日额度控制）。

### 环境变量与机密

- `THREADS_FILE_SECRET`（Secret）：用于签名 `/api/file/:token` 下载链接的随机密钥。
- `TURNSTILE_SITE_KEY`（Var/Secret）与 `TURNSTILE_SECRET_KEY`（Secret）：Cloudflare Turnstile 人机验证（fail-closed，两者齐备后开放解析）。
- `DAILY_SITE_LIMIT`（Var，默认 `500`）：全站每日解析上限。
- 绑定：Durable Object `QUOTA`（`Quota`）、D1 `PARSE_DB`（`parse_log`）、R2 `FEEDBACK_BUCKET`（`xhs-feedback-files`）。
