// 真宿主集成自检：在 DSH 自己的 Cordis 运行时里加载插件，并真正拉起 MCP 子进程。
//
// 与 contract.mjs 的区别：这里用的是 DSH 安装目录里那份真实的 @deepseek-ai/cordis，
// 因此能验证「插件在宿主里的加载方式」本身，以及 installation 兜底 import
// 能否解析到 @deepseek-ai/dsh-mcp-client。
//
// 必须在 DSH 使用的 Electron Node 下跑，普通 node 解析不到 app.asar 内的包：
//
//   ELECTRON_RUN_AS_NODE=1 "<DSH 安装目录>/DeepSeek Harness.exe" examples/integration.mjs
//
// Bash 里可写：
//   ELECTRON_RUN_AS_NODE=1 "$DSH_EXE" examples/integration.mjs
//
// 可用 DSH_INSTALL_DIR 指定 resources 目录（默认按 Windows 安装路径探测）。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function findResources() {
  const candidates = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath !== "") {
    candidates.push(process.resourcesPath);
  }
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR);
  // path.join("D:", "x") 在 Windows 上得到的是 "D:x"（盘符相对路径），
  // 不是 "D:\x"。必须自己拼上分隔符，否则默认探测永远落空。
  candidates.push("D:\\Program Files (x86)\\DeepSeek Harness\\resources");
  candidates.push("C:\\Program Files\\DeepSeek Harness\\resources");
  for (const dir of candidates) {
    const entry = path.join(dir, "app.asar", "dsh", "node_modules");
    if (fs.existsSync(entry)) return { resources: dir, modules: entry };
  }
  return undefined;
}

function findCordis(modules) {
  const dir = path.join(modules, "@deepseek-ai", "cordis");
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  return pathToFileURL(path.join(dir, pkg.main ?? "lib/index.js")).href;
}

const found = findResources();
if (found === undefined) {
  console.error("找不到 DSH 安装目录；请用 DSH 的 Electron Node 运行本脚本，或设置 DSH_INSTALL_DIR。");
  process.exit(2);
}

const { Context } = await import(findCordis(found.modules));

const routes = [];
const warnings = [];
const registered = [];

const ctx = new Context();
ctx.provide("webServer");
ctx.provide("tools");
ctx.set("webServer", {
  register(route) {
    routes.push(route);
    return () => {};
  },
  getOrigin() {
    return "http://127.0.0.1:0";
  },
  tapIndex() {
    throw new Error("插件不应调用 webServer.tapIndex");
  },
});
ctx.set("tools", {
  register(definition) {
    registered.push(definition);
    return () => {};
  },
});
ctx.logger.warn = (...a) => warnings.push(a.map(String).join(" "));

const mod = await import("../index.mjs");
ctx.plugin(mod);

// MCP 子进程启动 + initialize + tools/list 需要一点时间。
const deadline = Date.now() + 20000;
while (Date.now() < deadline && registered.length < 9) {
  await new Promise((r) => setTimeout(r, 250));
}

assert.equal(routes.length, 7, "路由应全部注册");
assert.deepEqual(
  routes.map((r) => `${r.kind}:${r.path}`),
  [
    "prefix:/faxin-gw",
    "exact:/faxin/api/status",
    "exact:/faxin/api/cookies",
    "exact:/faxin/api/settings",
    "exact:/faxin/api/open-login",
    "exact:/faxin/api/search",
    "exact:/faxin/panel.js",
  ],
  "路由形状",
);

assert.equal(warnings.length, 0, `不应有告警：${warnings.join(" | ")}`);
assert.equal(registered.length, 9, "应注册 9 个 MCP 工具");

const names = registered.map((d) => d.name).sort();
assert.deepEqual(
  names,
  [
    "mcp__faxin__faxin_check_login",
    "mcp__faxin__faxin_get_detail",
    "mcp__faxin__faxin_get_outline",
    "mcp__faxin__faxin_get_tiao",
    "mcp__faxin__faxin_import_cookies",
    "mcp__faxin__faxin_search_case",
    "mcp__faxin__faxin_search_law",
    "mcp__faxin__faxin_search_lib",
    "mcp__faxin__faxin_search_outline",
  ],
  "工具名",
);
for (const def of registered) {
  // 0.2.x 的 tools.register 要求 output 三件套，缺了会直接抛错。
  assert.ok(def.output, `${def.name} 缺少 output`);
  assert.ok(def.output.schema, `${def.name} 缺少 output.schema`);
  assert.equal(typeof def.output.render, "function", `${def.name} 缺少 output.render`);
}

console.log("integration: 7 条路由 / 9 个工具 / 无告警 —— 通过");

// MCP 子进程会撑住事件循环，显式退出。
process.exit(0);
