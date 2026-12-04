/**
 * 抖音 Cookie 工具 - HTTPS 代理 + IP 限流
 *
 * 解决的问题：
 *   GitHub Pages 是 https，后端是 http，浏览器会拦截混合内容。
 *   本 Worker 提供 https 入口，反向代理到 http 后端。
 *
 * 限流规则（按自然日，北京时间 UTC+8）：
 *   1. 静态页访问：每 IP 每天 10 次
 *   2. 获取抖音（/api/start）：每 IP 每天 1 次
 *   3. 其他 API 调用：每 IP 每天 200 次（防止刷接口）
 */

// 后端地址由 env.BACKEND 注入（wrangler.toml 的 [vars] 或 wrangler secret）。
// 刻意不写默认值：仓库公开后不应暴露真实服务器地址。
// 未配置时直接报错，避免静默地把请求打到错误的地方。
function backendOf(env) {
  const b = env && env.BACKEND;
  if (!b) {
    throw new Error('BACKEND 未配置：请设置 env.BACKEND（如 http://HOST:PORT）');
  }
  return String(b).replace(/\/+$/, '');
}

const LIMITS = {
  page: 10,        // 静态页
  start: 1,        // 获取抖音（核心限制）
  api: 200,        // 其他 API
};

// 北京时间日期字符串 YYYY-MM-DD
function bjDate() {
  const now = new Date();
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  return bj.toISOString().slice(0, 10);
}

// 距离北京时间明天 0 点的秒数
function secondsToReset() {
  const now = new Date();
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  const tomorrow = new Date(bj);
  tomorrow.setUTCHours(24, 0, 0, 0);
  return Math.floor((tomorrow - bj) / 1000);
}

function jsonResp(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
      ...extra,
    },
  });
}

function htmlResp(html, status = 200, extra = {}) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ...extra,
    },
  });
}

// 限流检查：返回 { allowed, used, limit, remain }
async function checkLimit(env, ip, kind) {
  const limit = LIMITS[kind];
  // 不做限流的类型
  if (!limit) return { allowed: true, used: 0, limit: 0, remain: 999 };

  const key = `rl:${kind}:${ip}:${bjDate()}`;
  let used = 0;
  try {
    const v = await env.RL.get(key);
    used = v ? parseInt(v, 10) : 0;
  } catch (e) {
    // KV 出错时放行，避免误伤
    return { allowed: true, used: 0, limit, remain: limit };
  }

  if (used >= limit) {
    return { allowed: false, used, limit, remain: 0 };
  }

  // 计数 +1，过期时间设 26 小时（跨天自动清理）
  try {
    await env.RL.put(key, String(used + 1), { expirationTtl: 26 * 3600 });
  } catch (e) {}

  return { allowed: true, used: used + 1, limit, remain: limit - used - 1 };
}

// 限流响应页
function limitPage(kind, info) {
  const isStart = kind === 'start';
  const reset = secondsToReset();
  const hours = Math.floor(reset / 3600);
  const mins = Math.floor((reset % 3600) / 60);

  return `<!DOCTYPE html><html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>今日次数已用完</title>
<style>
body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;background:#0b1220;color:#e6edf7;
display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;box-sizing:border-box}
.box{background:#151f32;border:1px solid #243349;border-radius:16px;padding:28px;max-width:440px;width:100%;text-align:center}
.icon{font-size:48px;margin-bottom:14px}
h1{font-size:19px;margin:0 0 12px;color:#f59e0b}
p{color:#8ea3c0;font-size:14px;line-height:1.8;margin:8px 0}
.hl{color:#00d4ff;font-weight:700}
.stat{background:#0b1220;border-radius:10px;padding:14px;margin:18px 0;font-size:14px;line-height:2}
.stat b{color:#00d4ff}
.tip{font-size:12.5px;color:#5a7290;margin-top:18px;line-height:1.7}
</style></head><body><div class="box">
<div class="icon">⏳</div>
<h1>今日次数已用完</h1>
<p>${isStart ? '每个 IP 每天只能获取 <span class="hl">1 次</span> 抖音 Cookie。'
             : '每个 IP 每天最多访问 <span class="hl">10 次</span> 页面。'}</p>
<div class="stat">
  已使用：<b>${info.used}</b> / ${info.limit}<br>
  剩余：<b>${info.remain}</b><br>
  重置倒计时：<b>${hours} 小时 ${mins} 分</b>
</div>
<p class="tip">限流按北京时间（UTC+8）每天 0 点重置。<br>
如果你确实需要多次获取，可以换一个网络环境（切换 4G/WiFi）。</p>
</div></body></html>`;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const path = url.pathname;

    // CORS 预检
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // 判断请求类型
    let kind = 'api';
    if (path === '/' || path === '/index.html') {
      kind = 'page';
    } else if (path === '/api/start') {
      kind = 'start';
    } else if (path === '/health' || path === '/api/state') {
      kind = 'api'; // 轮询类，宽松
    }

    // 限流检查
    const info = await checkLimit(env, ip, kind);
    if (!info.allowed) {
      if (kind === 'page' || request.headers.get('Accept')?.includes('text/html')) {
        return htmlResp(limitPage(kind, info), 429, {
          'X-RateLimit-Limit': String(info.limit),
          'X-RateLimit-Remaining': '0',
        });
      }
      return jsonResp({
        ok: false,
        error: 'rate_limited',
        message: kind === 'start'
          ? `每个 IP 每天只能获取 1 次抖音 Cookie，明天再试（${Math.floor(secondsToReset()/3600)} 小时后重置）`
          : `每 IP 每天最多 ${info.limit} 次，已用完`,
        used: info.used,
        limit: info.limit,
        resetInSeconds: secondsToReset(),
      }, 429);
    }

    // 代理到后端
    const target = backendOf(env) + path + url.search;
    const headers = new Headers();
    // 只转发必要头
    for (const [k, v] of request.headers) {
      if (['host', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
           'x-forwarded-proto', 'x-real-ip', 'content-length'].includes(k.toLowerCase())) continue;
      headers.set(k, v);
    }
    // 把真实 IP 传给后端（后端可做二次限流）
    headers.set('X-Real-IP', ip);
    headers.set('X-Forwarded-For', ip);

    let body = null;
    if (request.method === 'POST') {
      body = await request.arrayBuffer();
    }

    let resp;
    try {
      resp = await fetch(target, {
        method: request.method,
        headers,
        body,
        redirect: 'follow',
      });
    } catch (e) {
      return jsonResp({
        ok: false,
        error: 'backend_unreachable',
        message: '后端服务无法连接：' + e.message,
      }, 502);
    }

    // 构造响应，加 CORS 和限流头
    const outHeaders = new Headers();
    for (const [k, v] of resp.headers) {
      if (['content-encoding', 'content-length', 'transfer-encoding',
           'connection', 'access-control-allow-origin'].includes(k.toLowerCase())) continue;
      outHeaders.set(k, v);
    }
    outHeaders.set('Access-Control-Allow-Origin', '*');
    outHeaders.set('X-RateLimit-Limit', String(info.limit));
    outHeaders.set('X-RateLimit-Remaining', String(info.remain));
    outHeaders.set('Cache-Control', 'no-store');

    return new Response(resp.body, {
      status: resp.status,
      headers: outHeaders,
    });
  },
};
