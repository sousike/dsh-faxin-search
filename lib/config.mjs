// 配置与路径：所有参数可通过环境变量覆盖，便于独立调试。
// 注意：本模块会被「DSH 主进程内嵌 (index.mjs/gateway)」和
// 「MCP stdio 子进程 (server/mcp-server.mjs)」两处加载，
// 因此这里必须保持纯 Node、无 DSH 依赖。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_NAME = "dsh-faxin-search";
export const PLUGIN_VERSION = "0.3.2";

// MCP 命名空间：最终暴露给 agent 的工具名形如 mcp__faxin__search_law
export const MCP_SERVER_NAME = "faxin";
export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** 官方站点，镜像站为空时的默认上游 */
export const DEFAULT_BASE_URL = "https://www.faxin.cn";

/**
 * 规范化一个上游地址：补协议、去尾斜杠、校验。
 * 接受 `www.faxin.cn` / `https://www.faxin.cn/` / `http://host:8080` 三种写法。
 * 非法输入返回 null（调用方决定是回退默认值还是报错）。
 */
export function normalizeBaseUrl(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return null;
  let text = raw;
  // 已经带了协议就只认 http/https —— 否则 "ftp://x" 会被补成 "https://ftp://x"，
  // URL 解析出 host=ftp、path=//x，变成一个看起来合法、实际无法访问的地址。
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") return null;
  } else {
    text = "https://" + text.replace(/^\/+/, "");
  }
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  // 保留路径前缀（有的镜像挂在子路径下），只去掉尾部斜杠
  const pathname = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${pathname}`;
}

/**
 * 当前生效的上游地址。
 *
 * 优先级：环境变量 FAXIN_BASE_URL > 面板里保存的镜像站 > 官方站点。
 * env 放在最前是因为它是部署侧的硬覆盖；面板是用户当场切换镜像的入口，
 * 两者冲突时以部署侧为准更可预期。
 *
 * 本模块会被「DSH 主进程」和「MCP stdio 子进程」分别加载，两边的
 * process.env 可能不同（子进程只拿到 childEnv 挑出的子集），所以落盘的
 * 设置文件才是两边共享的事实来源。
 */
export function baseUrl(env = process.env) {
  return configuredBaseUrl(env) || DEFAULT_BASE_URL;
}

/** 用户显式配置的上游（含 env 覆盖）；没有配置时返回空串 */
export function configuredBaseUrl(env = process.env) {
  const fromEnv = normalizeBaseUrl(env.FAXIN_BASE_URL);
  if (fromEnv) return fromEnv;
  return normalizeBaseUrl(readSettings(env).baseUrl) || "";
}

/**
 * 读取落盘设置（目前只有镜像站地址）。
 * 与 Cookie 罐同目录、独立文件，写坏或读不到一律当作「没配置」，
 * 绝不让一个坏 JSON 把检索链路带崩。
 */
export function readSettings(env = process.env) {
  try {
    const text = fs.readFileSync(settingsFilePath(env), "utf8");
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    /* 缺失或损坏都按空设置处理 */
  }
  return {};
}

/** 写回设置；只做浅合并，避免面板与 MCP 子进程互相覆盖对方的键 */
export function writeSettings(patch, env = process.env) {
  const next = { ...readSettings(env), ...patch };
  const file = settingsFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return next;
}

export function userAgent() {
  return (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
  );
}

export function requestTimeoutMs(env = process.env) {
  const n = Number(env.FAXIN_HTTP_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30000;
}

export function maxResultsDefault(env = process.env) {
  const n = Number(env.FAXIN_MAX_RESULTS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : 20;
}

/** DSH 家目录：优先 DSH_HOME，其次用户主目录下的 .dsh */
export function dshHome(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

/**
 * 插件数据目录：会话 cookie 等持久化数据存放处。
 * 主进程（gateway/面板）与 MCP 子进程共用同一目录，经环境变量下发。
 */
export function dataDir(env = process.env) {
  const explicit = env.FAXIN_DATA_DIR;
  if (explicit) return explicit;
  // 支持常见布局：profiles/<name> 时放同级，否则直接放 dshHome 下
  return path.join(dshHome(env), "faxin-search");
}

export function sessionFilePath(env = process.env) {
  return path.join(dataDir(env), "session.json");
}

export function stateFilePath(env = process.env) {
  return path.join(dataDir(env), "state.json");
}

/** 面板可改的设置（镜像站等）落盘位置；主进程与 MCP 子进程共用 */
export function settingsFilePath(env = process.env) {
  return path.join(dataDir(env), "settings.json");
}

/** 注入给 MCP 子进程的最小环境子集 */
export function childEnv(env = process.env) {
  const pick = [
    "FAXIN_BASE_URL",
    "FAXIN_DATA_DIR",
    "FAXIN_HTTP_TIMEOUT_MS",
    "FAXIN_MAX_RESULTS",
    "DSH_HOME",
  ];
  const out = { ELECTRON_RUN_AS_NODE: "1" };
  for (const k of pick) {
    if (env[k] !== undefined && env[k] !== "") out[k] = env[k];
  }
  return out;
}

export const serverEntry = fileURLToPath(new URL("../server/mcp-server.mjs", import.meta.url));

/** Gateway 前缀：嵌入式登录入口。代理 www.faxin.cn 的同路径页面。 */
export const GATEWAY_PREFIX = "/faxin-gw";
export const API_PREFIX = "/faxin/api";
export const PANEL_PATH = "/faxin/panel.js";
export const PANEL_UI_PATH = "/faxin/panel-ui.html";
