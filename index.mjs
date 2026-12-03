// dsh-faxin-search —— DSH 客户端插件主入口
// 组成：
//  1) webServer 路由：/faxin-gw/*  法信官网反向网关（面板内完成一次登录，
//     会话 Cookie 被本机吸收，供所有检索工具复用）
//  2) webServer 路由：/faxin/api/* 状态 / Cookie 导入 / 结构化快速检索
//  3) webserver/index-inject 注入 /faxin/panel.js：左下角浮标 + 登录/检索面板
//     （DSH 0.2+ 的 Desktop 窗口不再经过 renderIndex，tapIndex 注入到不了渲染进程，
//      必须改用结构化注入行）
//  4) ctx.plugin(mcp-client, …)：把 faxin_* 检索工具挂到 agent 工具集
//     （公共名 mcp__faxin__search_law 等）；包由 DSH 安装提供，解析失败时只告警
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CookieJar } from "./lib/cookie-jar.mjs";
import { FaxinApi } from "./lib/api.mjs";
import { createGatewayHandler } from "./lib/gateway.mjs";
import {
  GATEWAY_PREFIX,
  API_PREFIX,
  MCP_SERVER_NAME,
  PANEL_PATH,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  DEFAULT_BASE_URL,
  baseUrl,
  configuredBaseUrl,
  normalizeBaseUrl,
  writeSettings,
  childEnv,
  serverEntry,
} from "./lib/config.mjs";

export const name = "faxin-search";
export const inject = ["webServer"];

const PANEL_FILE = fileURLToPath(new URL("./panel/client.js", import.meta.url));

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res, status, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function errText(err) {
  return (err && err.message) || String(err);
}

/**
 * 用系统默认浏览器打开登录页。
 *
 * 面板按钮里不能直接用 window.open —— 桌面窗口的页面在 dsh-app://app，主进程
 * 的 setWindowOpenHandler 只放行 http/https 的 shell.openExternal，其余一律 deny。
 * 所以把「打开浏览器」这件事放到宿主侧做：宿主随 DSH 跑，能拿到系统能力。
 *
 * 依次尝试 Electron 的 shell.openExternal（桌面端最正规），失败再退回各平台
 * 的系统打开命令。URL 由服务端自己拼，不接受客户端传入地址。
 */
async function openInSystemBrowser(url) {
  if (process.versions && process.versions.electron) {
    try {
      const { shell } = await import("electron");
      if (shell && typeof shell.openExternal === "function") {
        await shell.openExternal(url);
        return { via: "electron" };
      }
    } catch {
      /* Electron API 不可用，退回系统命令 */
    }
  }
  const { spawn } = await import("node:child_process");
  const platform = process.platform;
  let cmd;
  let args;
  if (platform === "win32") {
    // rundll32 不经过 cmd 解析，URL 里的 & ? 不会被吃掉
    cmd = "rundll32";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (platform === "darwin") {
    cmd = "open";
    args = [url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return { via: platform };
}

export function apply(ctx) {
  const disposers = [];
  const jar = new CookieJar(undefined, { logger: ctx.logger });
  const api = new FaxinApi({ jar });

  // —— 1) 登录网关 ——
  disposers.push(
    ctx.webServer.register({
      kind: "prefix",
      path: GATEWAY_PREFIX,
      handler: createGatewayHandler({ jar, logger: ctx.logger, prefix: GATEWAY_PREFIX }),
    }),
  );

  // —— 2) API ——
  disposers.push(
    ctx.webServer.register({
      kind: "exact",
      path: `${API_PREFIX}/status`,
      handler: async (req, res) => {
        try {
          const force = /[?&]force=1/.test(req.url || "");
          const r = await api.checkLogin({ force });
          json(res, 200, {
            ok: r.ok,
            diag: r.diag || "",
            hasCookies: !!r.hasCookies,
            liveCount: r.liveCount || 0,
            version: PLUGIN_VERSION,
            gateway: GATEWAY_PREFIX,
            plugin: PLUGIN_NAME,
          });
        } catch (err) {
          json(res, 500, { ok: false, error: errText(err) });
        }
      },
    }),
  );

  disposers.push(
    ctx.webServer.register({
      kind: "exact",
      path: `${API_PREFIX}/cookies`,
      handler: async (req, res) => {
        try {
          const method = String(req.method || "GET").toUpperCase();
          if (method === "GET") {
            json(res, 200, { ok: true, liveCount: jar.liveCount() });
            return;
          }
          if (method === "DELETE") {
            api.clearCookies();
            json(res, 200, { ok: true, liveCount: 0 });
            return;
          }
          if (method === "POST") {
            const body = await readBody(req);
            let parsed = {};
            try {
              parsed = JSON.parse(body || "{}");
            } catch {
              json(res, 400, { ok: false, error: "JSON 解析失败" });
              return;
            }
            const r = api.importCookies(String(parsed.cookie_header || ""));
            json(res, r.ok ? 200 : 400, r);
            return;
          }
          json(res, 405, { ok: false, error: `method ${method} not allowed` });
        } catch (err) {
          json(res, 500, { ok: false, error: errText(err) });
        }
      },
    }),
  );

  disposers.push(
    ctx.webServer.register({
      kind: "exact",
      path: `${API_PREFIX}/settings`,
      handler: async (req, res) => {
        try {
          const method = String(req.method || "GET").toUpperCase();
          const envPinned = normalizeBaseUrl(process.env.FAXIN_BASE_URL) || "";
          if (method === "GET") {
            json(res, 200, {
              ok: true,
              effective: baseUrl(),
              configured: configuredBaseUrl(),
              fromEnv: !!envPinned,
              defaultBase: DEFAULT_BASE_URL,
            });
            return;
          }
          if (method === "POST") {
            if (envPinned) {
              json(res, 409, {
                ok: false,
                error: "上游地址已被环境变量 FAXIN_BASE_URL 固定为 " + envPinned + "，面板无法修改",
              });
              return;
            }
            const body = await readBody(req);
            let parsed = {};
            try {
              parsed = JSON.parse(body || "{}");
            } catch {
              json(res, 400, { ok: false, error: "JSON 解析失败" });
              return;
            }
            const raw = String(parsed.baseUrl == null ? "" : parsed.baseUrl).trim();
            // 空字符串表示「恢复官方站点」
            const normalized = raw ? normalizeBaseUrl(raw) : "";
            if (raw && !normalized) {
              json(res, 400, { ok: false, error: "地址无效：" + raw });
              return;
            }
            writeSettings({ baseUrl: normalized });
            // 换站后旧会话必然失效，顺手把登录态缓存清掉，免得面板继续显示「已登录」
            api.resetLoginCache?.();
            json(res, 200, {
              ok: true,
              effective: baseUrl(),
              configured: configuredBaseUrl(),
              fromEnv: false,
              defaultBase: DEFAULT_BASE_URL,
            });
            return;
          }
          json(res, 405, { ok: false, error: `method ${method} not allowed` });
        } catch (err) {
          json(res, 500, { ok: false, error: errText(err) });
        }
      },
    }),
  );

  disposers.push(
    ctx.webServer.register({
      kind: "exact",
      path: `${API_PREFIX}/open-login`,
      handler: async (req, res) => {
        try {
          const method = String(req.method || "GET").toUpperCase();
          if (method !== "POST") {
            json(res, 405, { ok: false, error: `method ${method} not allowed` });
            return;
          }
          // 地址由宿主自己拼，不接受客户端传入，避免变成一个任意 URL 打开器
          const url = baseUrl() + "/login.aspx";
          const r = await openInSystemBrowser(url);
          json(res, 200, { ok: true, url, via: r.via });
        } catch (err) {
          json(res, 500, { ok: false, error: errText(err) });
        }
      },
    }),
  );

  disposers.push(
    ctx.webServer.register({
      kind: "exact",
      path: `${API_PREFIX}/search`,
      handler: async (req, res) => {
        let p = {};
        try {
          const body = await readBody(req, 2 << 20);
          p = JSON.parse(body || "{}");
        } catch (err) {
          json(res, 400, { ok: false, error: errText(err) });
          return;
        }
        const kind = String(p.kind || "");
        const max = Math.min(50, Math.max(1, Number(p.max_results) || 20));
        try {
          let data;
          switch (kind) {
            case "law":
              data = await api.searchLaw({
                keyword: String(p.keyword || ""),
                timeliness: String(p.timeliness || ""),
                lib: String(p.lib || "all"),
                maxResults: max,
              });
              break;
            case "case":
              data = await api.searchCases({ keyword: String(p.keyword || ""), maxResults: max });
              break;
            case "lib":
              data = await api.searchLib({
                keyword: String(p.keyword || ""),
                lib: String(p.lib || ""),
                maxResults: max,
              });
              break;
            case "tiao":
              data = await api.getTiao(p.law, p.tiao);
              break;
            case "outline":
              data = await api.searchOutline(
                String(p.keyword || ""),
                Math.min(20, Math.max(1, Number(p.max_results) || 10)),
              );
              break;
            case "detail":
              data = await api.getDetail(String(p.gid || ""), String(p.tiao || ""));
              break;
            default:
              json(res, 400, { ok: false, error: `未知 kind: ${kind}` });
              return;
          }
          json(res, 200, { ok: true, kind, data });
        } catch (err) {
          json(res, 200, { ok: false, error: errText(err) });
        }
      },
    }),
  );

  // —— 3) 面板脚本注入 ——
  disposers.push(
    ctx.webServer.register({
      kind: "exact",
      path: PANEL_PATH,
      handler: (req, res) => {
        let js;
        try {
          js = fs.readFileSync(PANEL_FILE, "utf8");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("panel script unavailable: " + errText(err));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(js);
      },
    }),
  );

  // DSH 0.2+：Desktop 的应用窗口由主进程直接送出 dsh-web-frontend 的 index.html，
  // renderIndex（含 tapIndex）不参与；窗口启动时再经 IPC 取结构化注入行。
  //
  // 两种形态的取址方式不同，但都能用「根相对路径」：
  //  - Web：页面就是 webServer 的 index.html，/faxin/panel.js 同源可达；
  //  - Desktop：页面在 dsh-app://app，主进程把静态资源之外的路径 forwardWebRequest
  //    给 Host webServer，所以 /faxin/panel.js 同样由本插件的路由响应（同源、无 CORS、
  //    不会撞混合内容拦截）。
  //
  // 这里用 kind:"script" 内联一段引导脚本，而不是 kind:"script-src"：
  // 后者会被启动流程 await，脚本 404 就直接把整个窗口推进致命启动失败页；
  // 引导脚本不阻塞启动，面板加载失败时只是少一个浮标。
  const panelBootstrap =
    `(function(){try{` +
    `if(window.__faxinPanelLoaded||window.__faxinPanelBooted)return;window.__faxinPanelBooted=1;` +
    `var s=document.createElement("script");s.src=${JSON.stringify(PANEL_PATH)};s.async=true;` +
    `s.onerror=function(){};document.body.appendChild(s);` +
    `}catch(e){}})();`;
  disposers.push(
    ctx.on("webserver/index-inject", (table) => {
      table.push({ kind: "script", placement: "body", text: panelBootstrap });
    }),
  );

  ctx.effect(() => () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        /* ignore */
      }
    }
  }, `${PLUGIN_NAME}.dispose`);

  // —— 4) MCP 工具桥（放最后，不阻塞启动；@deepseek-ai/dsh-mcp-client 由 DSH 安装提供） ——
  // 用动态 import 而不是顶层静态 import：包不可解析时整条插件不再直接崩掉，
  // 面板与网关仍然可用，只在日志里说明工具桥缺失。
  // apply 保持同步：Cordis 会把 prototype-bearing 的普通函数的返回值当构造器结果，
  // 因此异步挂载单独走，不阻塞插件激活。
  mountMcpTools(ctx).catch((err) => {
    ctx.logger?.warn?.(`[${PLUGIN_NAME}] MCP 工具桥挂载失败：${errText(err)}`);
  });
}

async function mountMcpTools(ctx) {
  let mcpClient;
  try {
    mcpClient = await import("@deepseek-ai/dsh-mcp-client");
  } catch (first) {
    // 兜底：profile 若把本插件作为 link 装在工作区目录里，Node 的包解析不经过
    // DSH 的 installation scope 路由，裸包名可能找不到。此时按运行中的
    // DSH 安装目录直接取同一份 mcp-client（主进程是 Electron，resourcesPath 可用）。
    const fallback = await importFromInstallation();
    if (fallback === undefined) {
      ctx.logger?.warn?.(
        `[${PLUGIN_NAME}] 未能加载 @deepseek-ai/dsh-mcp-client，faxin_* 检索工具未挂载：${errText(first)}`,
      );
      return;
    }
    mcpClient = fallback;
  }
  ctx.plugin(mcpClient, {
    transport: "stdio",
    serverName: MCP_SERVER_NAME,
    command: process.execPath,
    args: [serverEntry],
    env: childEnv(process.env),
    toolCallTimeoutMs: 120000,
    failOnStartupError: false,
  });
}

async function importFromInstallation() {
  const resourcesPath = process.resourcesPath;
  if (typeof resourcesPath !== "string" || resourcesPath === "") return undefined;
  const entry = [
    path.join(resourcesPath, "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-mcp-client", "lib", "index.js"),
    path.join(resourcesPath, "app", "dsh", "node_modules", "@deepseek-ai", "dsh-mcp-client", "lib", "index.js"),
  ];
  for (const file of entry) {
    try {
      if (!fs.existsSync(file)) continue;
      return await import(pathToFileURL(file).href);
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}
