// 带会话 cookie 的 HTTP 客户端（纯 Node fetch，手动跟随重定向以便
// 捕获每一跳 Set-Cookie 与登录页跳转检测）。
import { baseUrl, requestTimeoutMs, userAgent } from "./config.mjs";

export class SessionExpired extends Error {
  constructor(message) {
    super(message);
    this.name = "SessionExpired";
  }
}

export class FaxinHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "FaxinHttpError";
    this.status = status;
  }
}

const MAX_REDIRECTS = 8;

function looksLikeLoginPage(url, bodyHead) {
  if (/login/i.test(url)) return true;
  const head = String(bodyHead || "").slice(0, 3000);
  return (
    head.includes("请输入账号") ||
    head.includes("请先登录") ||
    (head.includes("登录法信") && !head.includes("退出"))
  );
}

function setCookieHeaders(res) {
  try {
    if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  } catch {
    /* ignore */
  }
  const raw = res.headers.get("set-cookie");
  if (!raw) return [];
  // 老实现把多条合并为一条逗号串，这里保守处理：仅当不含逗号分割歧义时切分
  return raw.split(/,(?=\s*[a-zA-Z0-9_.-]+=)/);
}

async function oneFetch(jar, method, targetUrl, { form, json, headers = {}, signal } = {}) {
  const base = baseUrl();
  const abs = /^https?:\/\//i.test(targetUrl) ? targetUrl : base + targetUrl;
  const cookie = jar.headerFor(abs);
  const hdrs = {
    "User-Agent": userAgent(),
    Accept: "*/*",
    ...(cookie ? { Cookie: cookie } : {}),
    ...headers,
  };
  let body;
  if (form) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (v === undefined || v === null) continue;
      params.append(k, String(v));
    }
    body = params.toString();
    hdrs["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
  } else if (json !== undefined) {
    body = JSON.stringify(json);
    hdrs["Content-Type"] = "application/json; charset=utf-8";
  }
  const res = await fetch(abs, {
    method,
    headers: hdrs,
    body,
    redirect: "manual",
    signal: signal || AbortSignal.timeout(requestTimeoutMs()),
  });
  // 吸收本跳 Set-Cookie
  const sc = setCookieHeaders(res);
  if (sc.length > 0) jar.store(sc, res.url || abs);
  return res;
}

/**
 * 带会话请求：手动跟随重定向（每跳保存 cookie），返回最终响应。
 * 若最终落到登录页，抛 SessionExpired。
 */
export async function sessionFetch(jar, method, targetUrl, options = {}) {
  let url = targetUrl;
  let m = method;
  let opts = { ...options };
  let hops = 0;
  let res;
  for (;;) {
    try {
      res = await oneFetch(jar, m, url, { ...opts, form: opts.form, json: opts.json });
    } catch (err) {
      if (hops === 0) {
        // 网络/超时重试一次
        res = await oneFetch(jar, m, url, { ...opts, form: opts.form, json: opts.json });
      } else {
        throw err;
      }
    }
    hops += 1;
    const status = res.status;
    const isRedirect = status >= 300 && status < 400 && res.headers.get("location");
    if (!isRedirect || hops > MAX_REDIRECTS) {
      // 记录是否被重定向到登录页
      const finalUrl = res.url || url;
      if (looksLikeLoginPage(finalUrl, "")) {
        res.finalUrl = finalUrl;
      }
      return res;
    }
    const location = res.headers.get("location");
    url = new URL(location, res.url || baseUrl()).toString();
    if (status === 303 || (m === "POST" && status !== 307 && status !== 308)) {
      m = "GET";
      opts = { headers: opts.headers };
    }
    // 丢弃已消费的 body（fetch manual 下未读 body 会挂起连接，需 cancel）
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 调用法信 .ashx 接口（表单参数），返回 {status, headers, finalUrl, text, buf, method}
 *
 * 为什么先 GET 再 POST：法信官方站对 .ashx 的 GET 与 POST 返回完全等价
 * （逐个接口核对过响应长度一致），但镜像站的反代上两者不等价 ——
 * POST 有时被丢掉（200 + 空体），有时返回一份「没有结果」的另一路后端
 * （AllCount 与 GET 完全不同、FirstHtml 是 no_content 占位）。
 * 先生成的问题是：空体一路走到 JSON.parse("") 变成
 * 「Unexpected end of JSON input」，看着像会话失效；有结果却返回占位页一路
 * 则被误判成「账号无权限」。所以统一走 GET，只有 GET 空体时才退回 POST。
 */
export async function formPost(jar, path, form, extraHeaders = {}) {
  const headers = { "X-Requested-With": "XMLHttpRequest", Referer: baseUrl() + "/", ...extraHeaders };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(form || {})) {
    if (v === undefined || v === null) continue;
    params.append(k, String(v));
  }
  const sep = path.includes("?") ? "&" : "?";
  const getPath = params.toString() ? `${path}${sep}${params.toString()}` : path;

  let res = await sessionFetch(jar, "GET", getPath, { headers });
  let buf = Buffer.from(await res.arrayBuffer());
  let text = buf.toString("utf8");
  let method = "GET";

  if (!text.trim()) {
    res = await sessionFetch(jar, "POST", path, { form, headers });
    buf = Buffer.from(await res.arrayBuffer());
    text = buf.toString("utf8");
    method = "POST";
    if (!text.trim()) {
      throw new Error(
        `上游返回空响应：${path}（已尝试 GET 与 POST）。` +
          `请确认当前上游 ${baseUrl()} 可用、会话未失效；镜像站若持续如此，请在面板换回官方 https://www.faxin.cn`,
      );
    }
  }

  const finalUrl = res.finalUrl || res.url || "";
  if (looksLikeLoginPage(finalUrl, text)) {
    throw new SessionExpired(`请求被重定向到登录页: ${path}`);
  }
  return { status: res.status, headers: res.headers, finalUrl, text, buf, method };
}

/**
 * 带会话 GET；对 HTML 页面做登录页检测。
 * 返回 {status, headers, finalUrl, text, buf, contentType}
 *
 * 5xx 直接抛错：上游故障或被限流时页面是空体/错误页，继续解析只会得到
 * 「(无标题) + 空正文」这种看起来成功、实际没内容的结果，比报错更误导。
 */
export async function sessionGet(jar, pathOrUrl) {
  const res = await sessionFetch(jar, "GET", pathOrUrl);
  const contentType = String(res.headers.get("content-type") || "");
  const buf = Buffer.from(await res.arrayBuffer());
  const finalUrl = res.finalUrl || res.url || "";
  if (res.status >= 500) {
    throw new FaxinHttpError(
      res.status,
      `上游返回 HTTP ${res.status}：${pathOrUrl}（服务端故障或被限流，可稍后重试；换回官方站见面板「上游站点」）`,
    );
  }
  if (looksLikeLoginPage(finalUrl, buf.toString("utf8").slice(0, 3000))) {
    throw new SessionExpired(`GET ${pathOrUrl} 被重定向至登录页`);
  }
  return { status: res.status, headers: res.headers, finalUrl, text: buf.toString("utf8"), buf, contentType };
}

export { looksLikeLoginPage };
