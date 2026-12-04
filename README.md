# dy-cookie-proxy

抖音 Cookie 获取工具的 HTTPS 代理层，附带按 IP 的每日限流。

## 这东西解决什么问题

有个网页工具，用来一键获取抖音的登录 Cookie（拿去做视频搬运自动化）。它的主体是跑在华为云服务器上的 Python 服务（`cookie_server.py`），只监听 http。

但是面板页放在 GitHub Pages 上，**GitHub Pages 是 https**。浏览器有混合内容策略：

```
https 页面 → fetch http 资源  →  被浏览器拦截
```

这个 Worker 就是中间层：

```
GitHub Pages (https)  →  dy-cookie-proxy (https)  →  华为云后端 (http)
```

顺带做了限流，防止被人拿去刷。

## 限流规则

按 **北京时间自然日** 计数，存在 `RL` KV 里，TTL 26 小时自动过期：

| 类型 | 键 | 每天上限 | 为什么这么设 |
|---|---|---|---|
| `page` | `rl:page:<ip>:<日期>` | 10 次 | 静态页，正常浏览够用 |
| `start` | `rl:start:<ip>:<日期>` | 1 次 | 核心限制，获取 Cookie 每天一次 |
| `api` | `rl:api:<ip>:<日期>` | 200 次 | 其他接口调用，防止刷 |

超限返回 429 + 倒计时页面。

## 它跑在哪

**Cloudflare Worker**，无 cron，纯被动 —— 有请求才干活。

这是必须留在 Cloudflare 的另一个例子：它需要**常驻 HTTP 入口**。GitHub Actions 只能定时跑脚本，没有监听端口的能力。

### 健康检查

它自己不会主动报错，所以另有一个 GitHub Actions workflow 每小时查一次：

```
.github/workflows/health.yml    cron 23 * * * *
```

**检查的是控制面，不是 HTTP 探测。**

最初用 `curl` 探 `/health`，结果 CI 拿到 403。排查发现 403 不是 Worker 的问题：

- 可能是 Cloudflare 的 Bot Fight Mode 拦了 CI 的 IP
- 也可能是后端 nginx 对非浏览器 UA 返回 403

两种情况都不代表服务挂了，但会让健康检查天天误报。而 `workers.dev` 在部分网络环境（比如国内）根本连不上，探测失败同样说明不了问题。

所以改成查 Cloudflare API：

| 检查项 | 含义 |
|---|---|
| Worker 是否在列表里 | 被删了会立即发现 |
| `RL` KV 绑定是否存在 | 缺了限流会失效 |
| `BACKEND` secret 是否存在 | 缺了代理会直接抛错 |

**代价**：只能确认「部署着、配置对」，不能确认「能正常代理」。业务可用性要靠实际请求发现问题。

发现异常会发飞书，消息里带上具体原因和日志链接。

## 数据怎么流

```
浏览器
  │ GET /api/start
  ▼
dy-cookie-proxy
  │ 1. 取 X-Real-IP / X-Forwarded-For / CF-Connecting-IP
  │ 2. 读 KV: rl:start:<ip>:<今天>
  │ 3. 超限 → 429
  │ 4. 未超限 → 计数 +1（写回 KV）
  ▼
华为云后端 http://HOST:8766
```

## 为什么不迁到 GitHub Actions

两个原因，都是硬限制：

**1. 没有 HTTP 入口。** 它是个代理服务，本质是「接收请求 → 转发 → 返回」。GitHub Actions 跑完就退出，没有监听端口。

**2. 限流计数需要同一请求内读写。** 流程是「读计数 → 判断 → +1 → 写回」，全在毫秒级完成。Cloudflare KV REST API 的传播窗口约 54 秒，搬过去会变成：

```
请求 A 读到 0  →  请求 B 读到 0  →  两个都放行  →  限制失效
```

## 部署

```bash
# 1. 建 KV
wrangler kv namespace create RL
# 填进 wrangler.toml 的 [[kv_namespaces]]

# 2. 配后端地址
wrangler secret put BACKEND
# 值形如 http://YOUR_HOST:8766

# 3. 部署
wrangler deploy
```

## 需要的凭据

| 名称 | 类型 | 说明 |
|---|---|---|
| `RL` | KV 绑定 | 限流计数 |
| `BACKEND` | Secret | 后端地址，形如 `http://HOST:PORT`。**故意不设默认值** —— 仓库公开，不应暴露真实服务器地址 |

没配 `BACKEND` 时 Worker 会直接抛错，不做静默兜底。避免配错了还把请求打到未知的地方。

> **2026-12-04 变更**：线上原来跑的是硬编码版本（`const BACKEND = 'http://...'`），
> 仓库里是脱敏版，两边不一致。现已重新部署脱敏版并配上 `BACKEND` secret，
> 现在线上和仓库代码一致。
>
> 健康检查会验证 `BACKEND` 是否存在 —— 如果哪天它丢了，你会收到飞书通知。

## 配套的东西

这个 Worker 是三个组件里的一环，另外两个不在本仓库：

| 组件 | 位置 | 作用 |
|---|---|---|
| `cookie_server.py` | 自有服务器 `HOST:8766` | Playwright 打开抖音、取 Cookie、缓存登录态 |
| 面板页 | GitHub Pages | 用户在手机上点的那个界面 |
| **本 Worker** | Cloudflare | HTTPS 代理 + 限流 |

> 后端的具体地址用 `BACKEND` secret 注入，不写进仓库。

后端的实现要点（供参考，不在本仓库）：

- 用 `launch_persistent_context` 把登录态写到磁盘，重启后不用重新扫码
- `/api/get_cookie` 直接读缓存文件，1-3 秒返回（对比重新登录要 15-30 秒）
- 只支持短信验证码登录，没有二维码

## 出问题怎么查

**CORS 报错**：检查 Worker 有没有正确返回 `Access-Control-Allow-Origin`，以及 `OPTIONS` 预检是否被处理。

**一直 429**：KV 里 `rl:start:<你的IP>:<今天>` 的计数超了。等北京时间过零点，或者让运维清掉那个键。

**502 / backend_unreachable**：后端服务没起来。检查 `cookie_server.py` 进程，以及服务器安全组有没有放行对应端口（80/443 当时是关着的，用的是 8766）。

**拿到的 Cookie 无效**：后端缓存的登录态过期了。用面板重新走一次短信登录，缓存会刷新。

## 许可

MIT
