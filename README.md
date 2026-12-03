# dsh-faxin-search（法信检索 · DSH 插件）

登录你自己的[法信](https://www.faxin.cn)账号后，为 DeepSeek Harness (DSH) 的 AI 提供**结构化法律检索工具**：法律条文、司法解释/司法文件、裁判规则（审判意见类内容）、法信大纲（法信码知识树）等，按“标题 / gid / 库别 / 公布与施行日期 / 时效性 / 条文全文”等字段返回。**可自动用于合同审查等任务中的法条与案例检索**。

## 功能
- **登录**：账号密码 + 一次人工验证（若有验证码/滑块照常处理）；会话 Cookie 只存本机，之后免重登。兜底：浏览器登录后粘贴 Cookie 导入。
- **检索工具（MCP，公共名 `mcp__faxin__*`）**：
  - `faxin_check_login` 会话检测（30 分钟缓存，`force=true` 强检）
  - `faxin_search_law` 法规检索（中央/地方，**时效筛选**：现行有效/失效/已被修改/尚未生效）
  - `faxin_get_tiao` **法条直达**：法规名（可简称）+条号 → 条文全文+文号+施行日期
  - `faxin_get_detail` gid 详情全文（含 meta 时效性/效力等级，可按条精确取）
  - `faxin_search_case` 裁判规则（编辑提炼的案例要旨；付费库以账号权限为准）
  - `faxin_search_lib` 专题库：国家条约/港澳法律/法学期刊/法律释义/立法资料/司法文件
  - `faxin_search_outline` / `faxin_get_outline` 法信大纲概念
  - `faxin_import_cookies` 手动导入会话
- **GUI 面板**：左下角“法”浮标——内嵌登录、会话状态、快速检索演示。面板经
  `webserver/index-inject` 注入，Web 与桌面窗口都生效。
- **镜像站**：面板「上游站点」一栏可粘贴镜像站地址（如 `https://faxin.example.com`
  或 `http://10.0.0.5:8080`），保存后登录网关与全部检索请求立即改走该地址，无需重启；
  留空即恢复官方站点。也可用环境变量 `FAXIN_BASE_URL` 在部署侧固定（此时面板置灰）。

## 安装（DSH Desktop 0.2.2+）

要求 DSH `0.2.2-rc.2` 及以上、Node `^22.19.0 || >=24`（`engines.dsh` 即兼容判定）。

**方式 A（图形界面）**：设置 → 插件 → 「添加本地插件目录」，选择本插件目录，启用后无需重启。

**方式 B（对 AI 说）**：让它用 `plugin_manager` 以 `install_bundle` 安装本目录的绝对路径。

> 不要把插件手抄进 profile 的 `package.json` / `cordis.patch.yml`，也不要在 profile 目录里跑
> `pnpm`：`@deepseek-ai/dsh-mcp-client` 由 DSH 安装本身提供，安装器会做正确的解析与登记。

装好后：`mcp__faxin__*` 工具出现在工具列表，左下角出现「法」浮标（可拖动，位置会记住；面板由
`webserver/index-inject` 注入，Web 与桌面窗口都生效）。

## 首次登录
1. 点左下角“法”→ 内嵌法信登录页用你自己的账号登录（密码只提交给上游站点）；
   内嵌页显示不全（验证码太小、滑块拖不动）时点“在系统浏览器打开登录页”，
   会在系统默认浏览器打开同一个上游登录页。桌面窗口不允许脚本另开窗口，
   所以这一步由宿主进程调用系统能力完成。
   注意：系统浏览器里登录出来的会话不会自动同步回插件 —— 登录后按 F12 把请求头里的
   `Cookie` 整行复制，粘到面板「兜底」框点“导入 Cookie”。
2. 点“我已登录，验证会话”，按钮下方给出结果文字，状态变绿即可。会话过期属正常，重来一次即可。

## 换镜像站
面板「上游站点」填地址 → 保存。地址会写进 `~/.dsh/faxin-search/settings.json`，
主进程与 MCP 子进程读同一份文件，所以检索工具也同步改道。换站后旧会话必然失效，
保存时会自动清掉登录态缓存，需要在新站点重新登录一次。

镜像站多半是反代，对 `.ashx` 接口的处理常与官方站不同（实测 POST 会被丢掉或返回
另一路「无结果」响应）。插件统一用 GET 调用这些接口——官方站对 GET/POST 返回等价，
镜像站则只有 GET 能拿到真实结果。若某镜像站仍报「上游返回空响应」，说明它连 GET 也不放通，
在面板换回官方 `https://www.faxin.cn` 即可。

## 检索使用建议
- 优先用**案由词**或**法条原文表述**（“买卖合同纠纷”“盗窃公私财物”）；抽象概念命中率低；
- 已知法规名+条号 → 直接 `faxin_get_tiao`；引用前用 `faxin_get_detail` 核对 **meta 时效性**；
- 裁判规则/类案等为付费库，账号无权限时工具会明确提示“库访问受限”；
- 请**低频使用**（裁判规则库尤其如此，频繁调用会触发平台临时限速）。

## 开发与运行
- 纯 Node（≥22）零外部运行时依赖；检索为带会话 Cookie 的 HTTP 调用。
- 单元冒烟：`node examples/smoke.mjs`（离线）。
- 宿主契约自检：`node examples/contract.mjs`（假 Cordis 上下文，校验路由与注入行）。
- 真宿主集成自检：`node examples/integration.mjs`（要求在与 DSH 相同的 Electron Node 下运行，
  见脚本头部说明；会真正拉起 MCP 子进程并断言 9 个工具注册成功）。
- 目录：`index.mjs`（入口）· `lib/`（api/http/parse/cookie/gateway）· `server/mcp-server.mjs`（MCP stdio）· `panel/client.js`（面板）。

## 合规与致谢
发布与使用前请阅读 `NOTICE.md`（合规边界、免责声明、第三方致谢）。
接口形态参考：[Emnllawlab/faxin-mcp](https://github.com/Emnllawlab/faxin-mcp)（MIT）。

## License
MIT License（见 LICENSE）。
