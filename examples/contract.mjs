// 宿主契约自检（离线，不需要真正的 DSH 运行时）。
//
// 用最小可用的假上下文跑一遍插件入口，断言它对 DSH 宿主暴露的契约：
//   - 注册的是 prefix + exact 路由，路径与 kind 正确，没有用已弃用的 tapIndex；
//   - 面板通过 webserver/index-inject 的结构化行注入，且是可直接执行的引导脚本；
//   - 服务缺失时只告警不抛错（插件不会拖垮宿主启动）。
//
// 用法：node examples/contract.mjs
//
// 这只是形状检查；真宿主下的加载与工具注册由 examples/integration.mjs 覆盖。

import assert from "node:assert/strict";

const routes = [];
const injections = [];
const warnings = [];

// Cordis 的插件上下文在真实运行时由宿主提供；这里实现入口真正用到的那几个成员。
const ctx = {
  logger: { warn: (...a) => warnings.push(a.map(String).join(" ")), info: () => {}, error: () => {} },
  webServer: {
    register(route) {
      routes.push(route);
      return () => {};
    },
    // 只要被调用就说明插件用了在桌面窗口里不生效的旧注入方式。
    tapIndex() {
      throw new Error("插件不应调用 webServer.tapIndex");
    },
  },
  on(event, listener) {
    if (event !== "webserver/index-inject") throw new Error(`意外的事件订阅：${event}`);
    injections.push(listener);
    return () => {};
  },
  effect(fn) {
    fn();
    return () => {};
  },
  // MCP 工具桥在本用例里不真正挂载：它依赖 DSH 安装内的包。
  plugin() {
    mcpMounts.push(arguments[0]);
    return () => {};
  },
};

const mcpMounts = [];

const mod = await import("../index.mjs");

assert.equal(mod.name, "faxin-search", "插件名");
assert.deepEqual(mod.inject, ["webServer"], "注入的服务");
assert.equal(typeof mod.apply, "function", "入口应导出 apply(ctx)");

mod.apply(ctx);
// apply 必须是同步完成的：Cordis 会把 prototype-bearing 的普通函数返回值当构造器结果。
assert.equal(routes.length, 7, "应注册 7 条路由");

const byPath = new Map(routes.map((r) => [r.path, r]));
const expected = [
  ["/faxin-gw", "prefix"],
  ["/faxin/api/status", "exact"],
  ["/faxin/api/cookies", "exact"],
  ["/faxin/api/settings", "exact"],
  ["/faxin/api/open-login", "exact"],
  ["/faxin/api/search", "exact"],
  ["/faxin/panel.js", "exact"],
];
for (const [path, kind] of expected) {
  const route = byPath.get(path);
  assert.ok(route, `缺少路由 ${path}`);
  assert.equal(route.kind, kind, `${path} 的 kind`);
  assert.equal(typeof route.handler, "function", `${path} 的 handler`);
}

assert.equal(injections.length, 1, "应订阅一次 webserver/index-inject");
const table = [];
injections[0](table, {});
assert.equal(table.length, 1, "应注入一行");

const row = table[0];
// 桌面窗口只应用结构化注入行；kind 必须是渲染端认识的那几种之一。
assert.equal(row.kind, "script", "注入行类型");
assert.equal(row.placement, "body", "注入位置");
assert.equal(typeof row.text, "string", "内联引导脚本");
assert.ok(row.text.includes('"/faxin/panel.js"'), "引导脚本应加载面板");
// 面板脚本加载失败时不能打断宿主启动，所以这里不能是会被 await 的 script-src。
assert.ok(!row.text.includes("script-src"), "不应依赖会被 await 的脚本行");
assert.doesNotThrow(() => new Function(row.text), "引导脚本应可直接执行");

// 工具桥异步挂载：这里拿不到 DSH 安装内的包，应当只告警、不抛错。
await new Promise((r) => setTimeout(r, 300));
assert.equal(mcpMounts.length, 0, "缺包时不应调用 ctx.plugin");
assert.equal(warnings.length, 1, "缺包时应告警一次");
assert.ok(warnings[0].includes("dsh-mcp-client"), "告警应说明缺的是哪个包");

console.log("contract: 7 条路由 / 1 行注入 / 无 tapIndex / 缺包只告警 —— 通过");
