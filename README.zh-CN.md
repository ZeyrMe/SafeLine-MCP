# SafeLine MCP（非官方）

[![npm version](https://img.shields.io/npm/v/%40zeyrme%2Fsafeline-mcp?color=cb3837)](https://www.npmjs.com/package/@zeyrme/safeline-mcp)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24_LTS-339933?logo=node.js&logoColor=white)](.node-version)
[![CI](https://github.com/ZeyrMe/SafeLine-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeyrMe/SafeLine-MCP/actions/workflows/ci.yml)
[![MCP: 3 Tools (Code Mode)](https://img.shields.io/badge/MCP-3_Tools_(Code_Mode)-6e56cf)](docs/architecture.md)
[![Default: readonly](https://img.shields.io/badge/Default-readonly_(256_ops_audited)-0e8a16)](docs/api-audit.md)

[English (README.md)](README.md) · [架构与信任边界](docs/architecture.md) · [256 项 API 审查表](docs/api-audit.md) · [测试与性能基线](docs/testing-and-performance.md) · [安全策略](SECURITY.md) · [贡献指南](CONTRIBUTING.md)

> **非官方声明**：本项目为独立的第三方 SafeLine（雷池 WAF）Model Context Protocol (MCP) 集成实现，与长亭科技（Chaitin Tech）**无任何官方关联、背书或维护关系**。禁止使用雷池/长亭官方商标或 Logo。

**SafeLine MCP** 通过标准 **MCP STDIO** 将 AI 编码助手连接到任意数量的雷池 WAF 实例，支持公网 HTTPS 直连、回环地址 HTTP 以及进程内 SSH 隧道。默认使用 **Code Mode**，仅暴露 **3 个工具（`instances`、`search`、`execute`）**，模型代码运行在隔离的 **QuickJS WebAssembly** 沙箱（`@earendil-works/pi-codemode`）中；传入 `--codemode=false` 可改为传统 MCP 工具模式。

两种工具模式均通过官方 MCP SDK STDIO serving 入口，自动兼容使用 `initialize` 的旧协议客户端
（`2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25`），以及使用 discovery 和逐请求
envelope 的 `2026-07-28` 客户端。现有启动命令和 CLI 配置无需调整。协议测试覆盖独立 raw 客户端与
SDK 客户端，各助手应用的实际兼容性仍需单独验证。OpenTelemetry 保持关闭，SDK 诊断仅通过受控的
`stderr` 输出。[本地诊断](#本地诊断)默认使用有容量上限的内存缓冲区。仅 `--log=file` 写入诊断文件。

本文描述当前检出的源码。通过 `npx` 运行时，请按实际安装版本核对[变更日志](CHANGELOG.md)。
[尚未发布的功能](CHANGELOG.md#unreleased)需要使用包含对应改动的构建版本。

## 为什么采用 Code Mode？

无论有多少授权操作，Code Mode 的 `tools/list` 都只有三个工具。建议先用 API 自带的过滤条件，再在无状态的 QuickJS WASM Worker 中选择字段或汇总数据。如果之后还需要完整结果，两种工具模式都可把大值保留为[会话资源](#有界输出资源)。在[本地基准](docs/testing-and-performance.md#output-resource-verification)中，内嵌 PNG 改为引用后，预览从 23,998 字节、4 个站点变为 3,998 字节、全部 18 个站点。这节省了模型上下文，不会减少上游流量。

```text
MCP 客户端（STDIO JSON-RPC）
  └─▶ instances / search / execute
        ├─ QuickJS WASM Worker（无网络权限、无 Node 全局对象、单次无状态）
        └─ 宿主 RequestGuard + 密钥脱敏 + 256 项静态白名单
             └─ 宿主 HTTP(S) / ssh2.forwardOut + 仅宿主注入 X-SLCE-API-TOKEN ─▶ 雷池 WAF
```

## 核心特性

- **默认 Code Mode**：仅暴露 `instances`、`search`、`execute`（`stdout` 严格保留给 JSON-RPC）。
- **可选传统工具模式**。`--codemode=false` 按授权操作动态注册原生 JSON Schema 工具，多实例自动去重，并提供 `instances`、`artifacts_read`、`operation_chain` 和 `feedback`。
- **默认只读**：所有实例默认 `--permission readonly`；变更类接口必须显式开启 `--permission full`。
- **256 项逐条审查白名单**：`93` 个只读、`83` 个 `full` 写操作、`80` 个全模式拒绝（详见 [docs/api-audit.md](docs/api-audit.md)），任何模式下均禁止访问鉴权、Token、用户、TOTP、许可证、私钥证书、SSRF 及原始二进制下载端点。
- **跨版本兼容**：`256` 是跨 SafeLine 版本的累计审计总数（`v9.4.7` 的 `236` 项 + `20` 项历史接口）。实例只暴露自身实时 Swagger 文档与白名单的交集，因此 `v9.4.7` 实例最多仍只暴露 `162` 项；不做版本检测、路径别名或 Method 转换。
- **多实例与进程内 SSH 隧道**：通过 `--instance` 混合直连与 SSH 隧道实例，基于 `ssh2.forwardOut` 直连对端地址（不监听本地端口、不调用外部 `ssh`、不开启远端 shell）。
- **纵深隔离与防泄漏**：QuickJS WASM 资源限额、仅宿主注入 `X-SLCE-API-TOKEN`、拒绝 3xx 重定向、AJV 类型/格式强校验、`known_hosts` / SHA-256 指纹校验以及日志与响应秘密自动脱敏。

---

## 快速开始

先在环境中导出雷池 API Token（推荐从**只读 Token** 开始）：

```bash
export SAFELINE_TOKEN="<your-safeline-api-token>"
```

### Claude Code CLI 一键添加

```bash
claude mcp add safeline \
  -e SAFELINE_TOKEN="<your-safeline-api-token>" \
  -- npx -y @zeyrme/safeline-mcp --url https://waf.example.com:9443
```

### 使用 `mcpServers` JSON 的客户端

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": ["-y", "@zeyrme/safeline-mcp", "--url", "https://waf.example.com:9443"],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

### Zed（`settings.json`）与 PI（`~/.pi/agent/mcp.json`）

<details>
<summary>展开 Zed 与 PI 客户端配置</summary>

**Zed（`settings.json` 中的 `context_servers`）**

```json
{
  "context_servers": {
    "safeline": {
      "command": "npx",
      "args": ["-y", "@zeyrme/safeline-mcp", "--url", "https://waf.example.com:9443"],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

**PI（`~/.pi/agent/mcp.json`）**

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@zeyrme/safeline-mcp",
        "--url",
        "https://waf.example.com:9443",
        "--permission",
        "readonly"
      ],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

</details>

### 多实例与 SSH 堡垒机混合配置

<details>
<summary>展开多实例与 SSH 隧道示例（含 <code>readonly</code> / <code>full</code> 分级）</summary>

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@zeyrme/safeline-mcp",
        "--instance",
        "{\"name\":\"hk\",\"url\":\"https://127.0.0.1:9443\",\"ssh\":\"root@bastion.example.com:2201\",\"tokenEnv\":\"WAF_HK_TOKEN\",\"insecure\":true}",
        "--instance",
        "{\"name\":\"us\",\"url\":\"https://waf.example.com:9443\",\"tokenEnv\":\"WAF_US_TOKEN\",\"permission\":\"full\"}"
      ],
      "env": {
        "WAF_HK_TOKEN": "<hk-token>",
        "WAF_US_TOKEN": "<us-token>"
      }
    }
  }
}
```

</details>

### 从本地源码直接运行（发版前或本地调试）

<details>
<summary>编译后直接通过 <code>node dist/cli/index.js</code> 接入客户端</summary>

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run build
```

```json
{
  "mcpServers": {
    "safeline": {
      "command": "node",
      "args": [
        "/abs/path/to/SafeLine-MCP/dist/cli/index.js",
        "--url",
        "https://waf.example.com:9443"
      ],
      "env": {
        "SAFELINE_TOKEN": "<your-safeline-api-token>"
      }
    }
  }
}
```

</details>

---

## 常见对话示例与 Code Mode 实战

接入后你可以直接这样向 AI 提问：

- **“检查所有雷池实例的就绪状态和当前权限级别。”** → 调用 `instances()`
- **“列出当前防护的应用名称、域名和拦截数，不要返回图标 Base64。”** → 在 `execute()` 中检查 `sites.list` 是否可用并选取字段
- **“分页拉取最近 20 条攻击事件并按站点或规则汇总。”** → 在 `execute()` 沙箱内一次请求或并发汇总
- **“尝试在只读实例上新建站点。”** → 本地权限检查在派发前拒绝该操作，返回的 `error.kind` 为 `permission_denied`。

将 JavaScript 函数体直接传给 `execute`。下面的示例先检查当前实例能否无参数查询站点，可用时只读一次列表，分别报告接口给出的总数和实际收到的条数，并省略大体积图标。

```js
const cap = (await safeline.capabilities())["sites.list"];
if (!cap.available || cap.required.length) return cap;
const result = await safeline.sites.list();
if (result.kind !== "collection") return { kind: result.kind };
return {
  total: result.total,
  received: result.items.length,
  sites: result.items.map((s) => ({
    id: s.id,
    title: s.title,
    domains: s.server_names,
    enabled: s.is_enabled,
    requests: s.req_value,
    blocked: s.denied_value,
  })),
};
```

---

## 工具一览

| 工具        | 入参                             | 说明                                                                                                                                    |
| ----------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `instances` | _(无)_                           | 两种模式的 `structuredContent` 均为 `{ instances: [{ name, status, permission, docsStatus, availableOperations, error? }] }`。          |
| `search`    | `{ instance?, code, truncate? }` | 用 `safeline.find()` 和 `safeline.example()` 发现接口，或通过同一命名空间的 `catalog()`、`operation()` 和 `schema()` 检查授权接口定义。 |
| `execute`   | `{ instance?, code, truncate? }` | 常见查询用 `safeline.sites.list()` 等辅助方法，其他只读 GET 用 `safeline.query()`，调用原始 API 用 `safeline.request()`。               |

两个工具都在 QuickJS 中运行异步函数体。直接写 `return await safeline.capabilities();`。单独写 `async () => { ... }` 只会定义函数。脚本疑似采用这种写法且没有输出或 API 请求时，`hints` 可能包含 `UNINVOKED_FUNCTION` 和改写示例。

配置多个实例时，调用 `search` 和 `execute` 都要在外层传入 `instance`。在 `execute` 中还可以
[读取已保存的输出](#有界输出资源)、[查询操作链](#操作链按需查询15)或[起草 Issue](#在本地起草-github-issue17)。这些本地操作不会发起雷池 API 请求。

在 `execute` 中，`await runtime.sleep(ms)` 提供可取消的宿主等待，用于有界间隔采样；`await runtime.budget()` 返回只读快照，包含剩余执行时间、API 请求数、响应字节、等待额度、请求槽位与宿主调用额度。等待仅接受整数 `0`–`30000` ms，每次执行最多 `100` 次，累计等待预算 `15000` ms。原有 `50` 次 API 请求、`60s` 超时及 `16 MiB` 累计响应限制不变。最多四个请求占用 HTTP 槽位，额外准入请求进入单次执行内的有界 FIFO 队列。宿主调用总计最多 `256` 次、同时挂起最多 `64` 个。不提供 Node 定时器、后台任务、跨调用调度、自动限流等待或写入重放。

传统模式固定提供 `instances`、`artifacts_read`、`operation_chain`、`feedback`，再为所有实例已成功发现且已授权的操作去重注册工具。业务操作参数为 `{ instance?, path?, query?, headers?, body?, requestApproval?, truncate? }`，其中 `path`、`query`、`headers` 是以声明参数名为键的对象。

---

### 跨版本发现与只读查询

在 `search` 中，`find` 使用本地中英文词表对权限可见的接口排序，支持 `catalog` 的筛选条件，默认最多返回 10 条。`example` 根据所选实例的参数生成请求模板。`missing` 列出需要补齐的必填项，`validated` 表示是否通过本地请求校验。生成示例不会发送业务请求。

```js
const matches = await safeline.find({ query: "查询网站攻击记录", method: "GET" });
const first = matches.operations[0];
return first ? await safeline.example(first.method, first.path) : null;
```

在 `search` 或 `execute` 中，`await safeline.capabilities()` 按所选实例列出各辅助方法的可用性、必填参数和分页支持。在 `execute` 中可调用 `safeline.sites.list(query)`、`safeline.sites.get({ id: 7 })`、`safeline.events.list(query)`、`safeline.rules.list(query)`、`safeline.system.arch()`、`safeline.statistics.attackBasic(query)` 和 `safeline.statistics.attackAdvanced(query)`。基础统计和高级统计各自对应独立接口。请按当前实例的要求传入查询参数。

这些方法和 `safeline.query({ method: "GET", path: "/api/open/site" })` 将可识别的列表整理为 `items`，按实际响应保留 `total`、`metadata` 和 `envelope`。其他结构通过 `value` 保留脱敏后的原值。需要原始 `{ data }` 结构或辅助方法不可用时，可调用 `safeline.request()`。

只有 `kind: "collection"` 表示识别到了列表。原始 HTTP 正文为 `{ data: { nodes, total } }` 时，列表位于 `res.data.data.nodes`。字段缺失或 `kind: "unrecognized"` 时，数量未知。报告零事件前应核对当前接口的筛选条件和时间单位。仅凭 `start` 或 `end` 的整数类型无法区分秒和毫秒，无法确认时应说明时间范围尚未核实。

```js
const events = (await safeline.capabilities())["events.list"];
if (!events.pagination) return events;
const result = await safeline.paginate({ method: "GET", path: events.path, maxPages: 5 });
return { received: result.items.length, complete: result.complete, reason: result.stopReason };
```

自动分页仅支持已确认从第 1 页开始，且声明了 `page`、`page_size`、`data.nodes` 和 `data.total` 的事件列表。默认每页 20 条，实例声明的上限更低时按该上限取值。在 `query` 外设置 `pageSize` 和 `maxPages`（1–50，默认 5）。每页都消耗本次执行的共享预算。逐页聚合可使用 `for await (const part of safeline.pages(options))`。请检查末次返回的 `complete` 和 `stopReason`。首个请求失败会抛出异常，后续请求失败、重复页、数据异常或达到上限时可能只返回部分结果。完整性按接口报告的总数判断，读取期间实时事件仍可能变化。

## 传统工具模式

当 MCP 客户端或模型无法可靠编写 Code Mode JavaScript 时，可使用传统工具：

```bash
npx -y @zeyrme/safeline-mcp --url https://waf.example.com:9443 --codemode=false
```

不传参数与 `--codemode=true` 均保持默认 Code Mode。非法值会在启动时明确报错；模式在进程生命周期内固定，不会根据模型名称或客户端类型自动切换。

传统模式的行为：

- 只暴露每个实例 OpenAPI 文档中已成功发现、且通过现有审计白名单与实例 `readonly` / `full` 权限检查的操作。
- 按授权操作并集注册一次。例如多个实例都有 `GET /api/open/site` 时，只注册一个工具，不会按实例重复整套工具。
- 多实例配置下，所有操作工具都必须显式传入 `instance`，即使该操作只存在于一个实例。不会自动选择或跨实例重试。
- 共享 Schema 仅用于发现和构造调用：属性取并集，必填字段取交集，可安全合并的枚举、类型与数值范围会宽松合并；最终仍由目标实例的原始 Schema 验证。
- 仅补充必要的可用性与参数差异，并按 UTF-8 字节长度选择更短描述。初始化失败的实例保持“未知”，不会被误报为“不支持”。
- 复用与 Code Mode 相同的请求校验、路径编码、白名单、传输、超时、取消、脱敏与输出裁剪。传统调用限制为 4 个并发执行，并使用有界等待队列。

共享 Schema 可能接受仅部分实例支持的参数，因此调用仍可能返回可修正的目标实例参数错误。请根据脱敏错误修正参数后显式重试。由于 `tools/list` 会包含每个操作的元数据，传统模式可能比 Code Mode 占用更多模型上下文。

### 请求与结果语义

- 两种模式都按声明类型传入 `query` 和 `headers`。例如，**仅当接口分别声明了整数数组和 JSON 对象时**，可传 `query: { ids: [1, 2] }, headers: { "X-Options": { enabled: true } }`。宿主负责校验并编码一次，不要预编码、对对象先做 `JSON.stringify`，也不要传入凭据或覆盖请求行为的 Header。
- Code Mode 的 `safeline.request()` 成功时仍返回 `{ data: <上游正文> }`；传统工具仍以 `value` 保存上游正文。空数组、`null`、零、`false`、`201`、`204` 与 `206` 都保持成功结果，不推测为业务失败。
- Code Mode 的 `requestCount` 统计获准进入执行队列的原始请求及辅助查询，分页时每页单独计数。传统模式的业务操作成功时该值为 `1`，`feedback` 等本地工具省略该字段。`httpAttempts` 统计实际 HTTP 尝试次数，包含重试。本地校验或权限检查拒绝时不派发业务请求。只有符合条件的 GET 请求会在同一实例、相同权限下自动重试。
- 错误包含有界的 `source`、`stage`、`dispatch`（`not-dispatched`、`dispatched`、`unknown`）、`outcome` 和 `retry` 事实，以及实际观察到的 HTTP 状态和选定上游诊断。`outcome: "unknown"` 不代表写入失败或已回滚；`retry.replay: "unsafe"` 表示不得盲目重放。重试建议本身不会执行请求。
- Code Mode 捕获到的请求错误提供脱敏后的 `error.detail`；未捕获的宿主错误在 MCP 外层保留同样事实。脚本自行创建或修改的异常仍是不可信脚本错误。原始错误正文、HTML、stack、调用方 URL、凭据及未列入白名单的响应头不会透传。
- 每次 Code Mode 执行包含冻结的 `executionSummary`：`requested = succeeded + failed + unknown + unsettled`，且 `notDispatched = requested - dispatched - unknownDispatch`。等待统计与可选 `termination` 描述预算、超时、取消及宿主失败。这些事实不推断未来循环迭代、已确认业务副作用或安全重放。`runtime.budget()` 只是观察值，不是预留许可或上游成功保证。遇到 `429` 时可读取 `retry.afterSeconds`，显式选择有界等待或停止；不会自动重新提交请求。
- 支持的查询序列化：OpenAPI form 的重复键或 CSV、空格/竖线/Tab 分隔、deepObject 及 JSON 参数 content；Swagger 2.0 `multi`、`csv`、`ssv`、`tsv`、`pipes`。路径支持标量/数组 `simple`、`label`、`matrix`；已声明 `simple` header 支持标量、数组及对象，使用 JSON `content` 的 header 按 JSON 发送。`allowReserved` 保留普通查询保留字符；包含 `&`、`=`、`?`、`#` 的值仍编码，不能制造查询参数或 fragment 结构。
- Cookie 参数、不支持位置的 Swagger 集合格式、不支持媒体类型的参数 content、以及无法安全表达的嵌套序列化都会确定性地本地拒绝，不会静默转成字符串。两种模式都拒绝未知 query/header 键，包括没有声明参数时的任意键。`null` 必须符合声明 Schema，并使用空查询值；空数组在验证后省略。

兼容性说明：依赖任意未知 query 键、标量声明同时接受数组、`"001"`/`"1e3"`/`"0x10"` 数值转换，或对象/数组 `String(value)` 强制转换的旧调用，须改为声明要求的输入形状。现有成功响应包装与工具名称不变。此前第五个并发 API 调用会导致 `Promise.all()` 批次失败，现在改为排队；并发调用仍不构成事务或有序写入保证。

---

## 单操作审批

`--approval=auto|required|off` 控制两种工具模式中的标准 MCP **Form Elicitation**。
宿主先验证真实实例、白名单、权限、操作绑定和参数，再进入审批；用户确认不会增加 API 权限。

| 策略           | 行为                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto`（默认） | 普通调用沿用现有权限。当前任务需要确认时，对该操作传入 `requestApproval: true`。发起前已知 Form 不可用时，可按原权限继续，并返回 `approvalUnavailable: true`，不声称获得确认。 |
| `required`     | 每个已获授权、tier 为 `full` 的操作，首次派发前都必须取得单独有效的肯定响应。能力缺失、拒绝、取消、超时或异常输入均阻断；不强制审批 readonly 操作。                            |
| `off`          | 不发送审批表单；显式意图不生效，并返回 `approvalIgnored: true`。客户端原生工具确认仍由客户端控制。                                                                             |

先检查实际实例的操作 schema，再在 Code Mode 中申请确认：

```js
const response = await safeline.request({
  method: 'POST', path: '/api/open/site',
  body: { /* 按该实例 schema 提供必需字段 */ },
  requestApproval: true,
});
return response.data;
```

操作失败时也要检查结果中的 `approvalUnavailable` 或 `approvalIgnored`。两者都不代表用户已批准。

传统工具把 `requestApproval: true` 放在顶层，与 `instance`、`path`、`query`、`headers`、
`body` 并列。宿主字段不会传给上游，也不覆盖这些分组内的业务同名字段。模型提供的是申请意图；
聊天中的“同意”、业务 body 的布尔值、annotation，或仅有 `accept` 而没有明确肯定内容，均不能授权。
拒绝或审批失败后应停止并说明原因，不得去掉意图、替换参数或悄悄重试。auto 一旦真正发起审批，
任何失败都不会降级成直接执行。客户端宣告支持却返回 `-32601`，属于本次审批失败。

| 协商版本                   | 两种工具模式中的 Form 路径                                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `2024-11-05`、`2025-03-26` | 尚无标准 Elicitation；auto 显式申请时披露不可用，required 的 full 操作拒绝执行。                                                       |
| `2025-06-18`、`2025-11-25` | 直接等待标准 legacy `elicitation/create`。兼容空对象 `elicitation: {}` 的 form-only 声明及显式 `form: {}`；仅 URL 或没有能力时不可用。 |
| `2026-07-28`               | 标准 `input_required`、按 ID 关联的 `inputResponses` 和不透明 `requestState`；逐请求读取 envelope 能力。                               |

现代续接保留原来的有界 job 和 QuickJS Worker，不重跑脚本或已经执行的操作。支持相继操作与
`Promise.all`，每轮展示一个 Form；多传、漏传、陌生或重复的回答键均拒绝。state 绑定当前连接，
只能消费一次。现代两轮之间没有活跃 request ID 可取消，这段等待由审批期限、逻辑调用期限、
EOF 和连接清理约束；活跃 handler 使用当前请求的取消信号。没有持久化或跨进程续接；重启或
状态丢失后，旧 state 不能恢复授权。

表单显示真实实例、操作及有效参数。关键决策信息被脱敏、裁剪、不安全或超限时，拒绝盲批。
单次审批最多等待 30 秒。逻辑调用的 60 秒总时限包含各轮等待，续接时不会重新计时。每调用累计最多 16 次审批、
同时待批 4 项；每连接待批最多 8 项、进程最多 16 项。不可变快照单项最多 4 MiB，待批快照合计
最多 16 MiB。现有 Worker、HTTP、内存、请求和输出限制继续生效，资源读取不申请审批。

批准仅允许尝试这一个操作，不代表上游成功或可回滚。派发后超时或取消仍可能保留既有
`dispatched_unknown` / `response_discarded` 不确定性，不能盲目重放写入。审批事件只保留固定的
生命周期事实，不记录表单、参数或 state；不会增加远程服务传输。必须确认时使用 `required`。
客户端没有声明 Form 能力时，`required` 会以 `approval_unavailable` 阻断
`full` 级操作，这不代表真人拒绝。自动响应也不证明真人同意。依赖客户端界面前，请先做
[离线验收](docs/client-acceptance.md)。

## 有界输出资源

较大的授权结果可包含信封级 `resources` 表，与上游字段（包括同名 `artifacts` 字段）分离。
只有宿主生成的表项才是资源引用。媒体值替换为 `[Resource]` 后，由 RFC 6901 `path` 指明位置；
`/value` 快照可恢复裁剪预览背后的安全文本或 JSON。小结果保持原有结构。
`truncate: false` 仍受 120,000 字符 / 262,144 字节硬上限约束。

用返回的 URI 在**同一连接、同一实例**中按需读取。Code Mode 下在 `execute` 中运行：

```js
return await artifact.read({ uri: "<resources 中的 uri>", offset: 0, length: 1024 });
```

传统模式提供 `artifacts_read({ instance?, uri, offset?, length? })`。响应包含
`encoding: "base64"`、`data`、`offset`、`nextOffset`、`total`、`eof`。每块独立解码后拼接字节，
最后再按 UTF-8 解码或解析 JSON。游标计量保存的字节；即使块边界位于 Unicode 字符中间，也能精确重组。
以实际返回的 `nextOffset` 前进；每次最多读取 1,024 字节，不会重新请求上游。
Code Mode 读取消耗宿主调用及累计响应预算，不计为业务 API 请求。成功读取后，本次执行不能再发布新资源。
如果批量结果会被截断，或混入了需要单独处理的媒体，服务会返回 `resource_read_output_limit`，
请改为返回更小且不含媒体的结果。按需读取即可，读回所有分块可能比原始数据占用更多上下文。

`truncated` 表示本地损失或不完整预览；`recovery: "complete"` 表示预览与资源合计可恢复完整安全表示，
`partial`、`unavailable` 明确表示仍有损失。
能恢复的是获准保存的归一化安全表示，不能恢复脱敏前秘密、不支持的对象或脚本已投影丢弃的字段。
传输层已将响应转换成文本时，也不能据此恢复原始 HTTP 二进制字节。

资源仅驻留内存，最长 15 分钟，并随连接、实例或进程关闭失效。单资源 4 MiB、每连接 16 MiB、
进程 32 MiB / 256 项，元数据和预留也计入配额。容量不足拒绝新准入，不为新资源淘汰有效旧引用。
有效期从预留时起算。不持久化文件，不提供远程资源服务，也不抓取 URL。未知、过期、无权读取的引用
统一返回不可用；资源读取失败不会重放业务操作。

媒体识别只检查至少 2,048 个 UTF-8 字节的完整字符串。支持的文本 data URL 经完整解码、脱敏后保存。
`application/json` 类型的 data URL 还会按结构脱敏，存储的 JSON 可能经过重新序列化；无效或超出预算的文档会被省略。
HTML/XML/SVG 仅作为纯文本处理。PNG 支持保守子集：有界、非交错、检查 chunk/CRC/解压、不含附加元数据或尾随数据，
并检查完整压缩内容及还原像素中的秘密。不支持或不安全媒体明确省略。签名不是渲染安全认证，也不能发现
未知密文或隐写秘密；默认不发送原生 image 内容。

原生 MCP Resources 复用同一存储和授权，不枚举动态私有资源。协商版本为 `2025-06-18` 及以上时，
结果中还会附带 `resource_link` 块。标准 `resources/read` 仅完整返回不超过
1,024 字节的资源；较大资源明确引导使用分块读取工具，不扩展标准 range 参数。即使客户端不展示
`resource_link`，模型也可以使用资源表和分块读取工具。请[分别验证读取能力和界面呈现](docs/client-acceptance.md)。

---

## CLI 参数与多实例配置

### CLI 参数

`--codemode`、`--approval`、`--log`、`--log-level` 和 `--log-dir` 作用于整个进程，可与
`--instance` 同用。表中其他参数用于配置单个实例。

| 参数                       | 默认值           | 说明                                                                                                                                                         |
| -------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--approval <mode>`        | `auto`           | 标准 Form 审批：`auto`、`required` 或 `off`，独立于实例权限和工具模式。                                                                                      |
| `--codemode <boolean>`     | `true`           | `true` 保持 `instances` / `search` / `execute`；`false` 注册传统逐操作工具。                                                                                 |
| `--url <url>`              | 必填             | 绝对 `http://` 或 `https://` 地址（禁止 query、fragment、userinfo）。未启用 `--ssh` 时，明文 `http://` 仅允许回环主机（`127.0.0.0/8`、`localhost`、`::1`）。 |
| `--name <name>`            | `default`        | 实例名称（`[a-zA-Z0-9._-]{1,64}`）。                                                                                                                         |
| `--token-env <envVar>`     | `SAFELINE_TOKEN` | 存放 `X-SLCE-API-TOKEN` 的环境变量名。                                                                                                                       |
| `--permission <level>`     | `readonly`       | `readonly` 或 `full`。                                                                                                                                       |
| `--ssh <user@host[:port]>` | -                | SSH 隧道（默认端口 `22`；IPv6 需用方括号如 `admin@[::1]:2222`），指定后目标 `--url` 在 SSH 远端解析。                                                        |
| `--ssh-key <path>`         | -                | 显式私钥路径（支持 `~`）。未指定时先探测并尝试可达的 `SSH_AUTH_SOCK`，再依次回退 `~/.ssh/id_{ed25519,ecdsa,rsa}`。                                           |
| `--ssh-fingerprint <fp>`   | -                | OpenSSH `SHA256:...` 主机密钥指纹；未指定时校验系统 `known_hosts` 并拒绝未知主机。                                                                           |
| `--insecure`               | `false`          | **仅跳过当前实例的 HTTPS 证书校验**（会在 `stderr` 打印警告，不影响 SSH 主机校验）。                                                                         |
| `--swagger-url <url>`      | 自动发现         | 指定后只读取该同源 Swagger/OpenAPI JSON 路径或 URL，失败时该实例的接口发现不可用。                                                                           |
| `--log <mode>`             | `memory`         | 本地诊断：`memory`（默认）、`file`（内存 + 本地 JSONL）或 `off`。不影响安全脱敏。                                                                            |
| `--log-level <level>`      | `info`           | 可选 `debug`、`info`、`warn` 或 `error`。启用日志时，仅过滤 `host.diagnostic` 事件。                                                                         |
| `--log-dir <path>`         | 平台默认目录     | `--log=file` 的日志目录。必须与 `--log=file` 同用；不安全位置会被拒绝，不会回退到当前目录或系统临时目录。                                                    |

### 多实例模式（`--instance`）

每个目标传入一项 `--instance <json>`。对象必填 `name` 和 `url`，可选 `tokenEnv`、`permission`、
`ssh`、`sshKey`、`sshFingerprint`、`insecure`、`swaggerUrl`。仅在需要的目标上设置 `"permission":"full"`。
与单实例参数混用、字段未知、实例名重复或缺少 Token 都会导致启动失败。

### 操作链按需查询（#15）

多步操作后，可查询已观察到的业务操作、审批、HTTP 尝试及证据缺口。Code Mode 仍只有三个
MCP 工具；在 `execute` 中使用：

```javascript
return await chain.list({ limit: 5 });
```

列表有记录时，从 `structuredContent.value.items` 中选取目标 `callId`，替换下方占位符，在同一连接内另调一次 `execute`。

```javascript
return await chain.read({ callId: "<列表返回的 callId>", limit: 5 });
```

传统模式增加一个固定工具 `operation_chain`，输入为
`{ action: "list", instance?, since?, until?, outcome?, limit?, cursor? }` 或
`{ action: "read", callId, instance?, limit?, cursor? }`。Code Mode 的 `chain.list/read`
接受同样字段但省略 `action`。Code 默认查询执行所选实例，显式 `instance` 可选择当前有权的其他实例；
传统模式未指定实例时包含本连接当前有权实例。ID 只是定位符，不授予其他连接、以前运行、已移除实例
或已撤销操作的访问权。

列表默认最近 24 小时的 5 次调用，最多 20 次、时间窗口最多 7 天；详情默认 5 个操作，最多 10 个，
优先显示失败或未知证据。每个操作的尝试、审批和证据引用也有限额，`omitted` 表示省略数量。
翻页时保留原查询参数，把返回的 `nextCursor` 传给输入字段 `cursor`。游标 60 秒过期，绑定证据成员和截止点，证据保留状态或权限
变化后返回 unavailable。`hasMore`、`display`、`continuation` 表达分页，与证据缺失分开。
每次查询最多 48 KiB；每次执行最多 8 次、2 个并发查询，累计查询响应最多 256 KiB，仍受原有宿主调用、
取消、时间和响应预算约束。链结果采用有界分页，不资源化；执行中查询过链时最终输出也不进入资源存储。

内存发生淘汰后，未指定时间或结果筛选条件的列表可能返回 `status: "partial"` 和 `history: "recent_memory"`。
此时仅对最近 1,024 个序号位置内有可见操作证据的调用分页，`hasMore: false` 只代表这一视图已读完，
不代表整个时间窗口都已查完。回查更早记录时，请另起查询，显式传 `since` 或 `until`（UTC，如
`2026-01-01T00:00:00.000Z`），或直接读取已知 `callId`。保留期限、当前权限和读取预算仍然适用。

`observedCounts` 分开统计操作、HTTP 尝试、审批和派发状态。批准只证明获得许可；未知派发或缺终态
不能证明未发送。成功响应只证明已观察到该响应，不独立验证远端状态。`bridge_submitted`、
`output_submitted` 表示宿主交付，不证明模型已读；`response_discarded` 可与上游成功同时存在。
脚本之后失败不会抹掉先前操作的成功事实，所属调用可为 partial。并发操作按显式关系归属，不猜测数据依赖。
仅在可证明调用属于单一实例时展示调用级输出和终止信息，否则以 `unattributed_scoped` 隐去这些元数据。

`available`、`partial`、`unavailable` 描述选区证据；它不是持久化或防篡改审计保证，缺失记录可能还包含
未观察到的操作。内存不跨重启保留；`--log=off` 时不可用。POSIX file 模式可从 writer 可信段补充当前会话
已淘汰记录；Windows 目前只使用内存视图，不补读磁盘。不浏览任意日志或开放跨会话历史。查询不发送
业务 HTTP、不申请审批、不重试、恢复或回滚。不捕获正文及配置前后状态，不生成 diff，也不额外 GET。

### 在本地起草 GitHub Issue（#17）

可以请助手准备故障报告、兼容性报告或功能建议。Code Mode 下单独调用一次 `execute`，在外层指定目标 `instance`，代码示例如下。

```javascript
return await feedback.draft({ kind: "bug", diagnostics: { area: "discovery" } });
```

传统模式下调用 `feedback`，例如 `{"kind":"enhancement"}` 或
`{"kind":"compatibility","instance":"test","diagnostics":{"area":"validation"}}`。
只有传统模式的 `feedback` 接受内层 `instance`。多实例环境需要选定一个目标才能附上证据。
省略 `diagnostics` 就会跳过读取。即使传入 `diagnostics: {}` 也会请求诊断摘要。

可选的筛选条件包括 `area`（`startup`、`discovery`、`transport`、`validation`、`permissions` 或 `execution`）、
当前连接的 `callId`，以及包含起止时刻的 `since` 和 `until`，时间格式如 `2026-01-01T00:00:00.000Z`。
请尽量缩小范围。两个示例的 `structuredContent.value` 都包含 `draft.title`、`draft.body`、`guidance`、
`diagnostics.status` 和 [GitHub 新建 Issue 链接](https://github.com/ZeyrMe/SafeLine-MCP/issues/new)。
`not_requested` 表示跳过读取，`available` 和 `partial` 表示有可用或部分证据。关闭日志等情况下，
`unavailable` 仍会返回模板。服务无需 GitHub 凭据，不会上传或自动提交。每份草稿最多 4 KiB。
每次 `execute` 最多起草四次，同时最多两次。调用后，本次执行的最终输出不会另存为资源。

**公开前请逐项复核。** 用确认过的事实补全占位内容，只复制审阅后的标题和 Markdown 正文。
外层工具结果可能包含实例名和脚本输出。请移除个人信息、内部环境标识、业务数据、凭据及其编码形式。
即使简短的版本和故障摘要也可能透露环境信息。敏感安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。
由你决定是否打开链接并手动提交。

### 本地诊断

服务保留有限的运行时记录用于本地排障。[操作链](#操作链按需查询15)展示已观察到的操作，
[反馈草稿](#在本地起草-github-issue17)可按需附上简短摘要。完整诊断报告仅供宿主内部使用。缺少记录时，操作结果可能仍然未知。

- **默认（`--log=memory`）**：最近 `2,048` 条事件（最多 `2 MiB`）保存在进程内存中。不写入磁盘、不创建目录、不提供任何网络端点。
- **`--log=file`** 同时写入本地 JSONL。Linux 在 `XDG_STATE_HOME` 为绝对路径时使用 `$XDG_STATE_HOME/safeline-mcp`，否则使用 `~/.local/state/safeline-mcp`。macOS 使用 `~/Library/Logs/SafeLine-MCP`，Windows 使用 `%LOCALAPPDATA%/SafeLine-MCP/Logs`。可用 `--log-dir` 指定目录。POSIX 文件权限为 `0600`，目录为 `0700`。单段 `4 MiB` 轮转，每进程最多 `2` 段，保留 `7` 天。目录容量目标为 `64 MiB`，多进程并发时可能短暂超出。服务会尝试创建缺失的目录。创建、检查或写入失败时会降级为仅内存诊断，并通过 `stderr` 警告。
- **`--log=off`**：不保留可选事件。安全脱敏、权限检查和关键 `stderr` 诊断不受影响。

文件写入队列满时，丢弃的是日志记录，业务请求不受影响。服务按原因合并丢失数，尽力写入 `sink.gap`，并通过 `stderr` 限次告警。后续写入可以恢复，但本进程的持久化状态仍为 `degraded`。

事件只包含宿主控制的元数据：进程/会话/调用/操作/尝试标识、HTTP 状态、字节数、耗时、有界错误类别、dispatch/resolution 事实和截断标记。请求路径、查询串、请求头、请求体、脚本、沙箱控制台输出、堆栈、实例地址和凭据永远不会被记录。事件使用宿主生成的显式 ID 和进程内单调序号关联；序号缺口可能来自过滤、范围选择、内存淘汰、截断或丢失，不能据此认定某个操作丢失。`dispatch: "dispatched"` 仅表示观察到响应字节或请求 `finish` 事件，不代表上游已接收或已执行；本地 `write` 成功也不代表客户端或模型已读取结果。每个返回结果的工具调用（包括错误结果）都恰好记录一条
`output.end`；GET 重试的各次尝试依次编号为 `1`、`2`。最后一条 `process.end` 事件只记录关闭时观察到的
持久化状态（`off`、`memory`、`file` 或 `degraded`）；由于该事件写于最后一次刷盘之前，刷盘是否成功
会输出到 `stderr`。最终刷盘超时或失败时，CLI 也会通过 `stderr` 警告。
单独的协议探测不计为会话。客户端探测后回退到旧协议并完成初始化时，只记录一次会话。传统模式下，调用未注册的工具只记为 `unknown`，不记录客户端传入的工具名。
stdin EOF 或关闭信号到来时，会先取消并等待发现流程和在途工具调用结束，再记录 `process.end` 并执行最终刷盘。已返回的沙箱错误不计为输出丢弃；调用事件保留宿主观察到的终止分类，不采信脚本伪造的值。

脱敏在数据跨越信任边界（QuickJS 宿主桥、工具结果、协议错误）前执行，并在每个输出边界再次防御性处理。它会遮蔽已知实例 Token（含常见 Base64、hex、JSON 转义和 URL 编码变体）以及凭据形态内容，例如 `Authorization`、`Cookie`、`Bearer`、JWT、PEM 私钥和 password/token 键值对。合法的 WAF 数据——攻击源 IP、域名、规则、统计信息以及形如 `token=rule-037` 的占位文本——会被保留。未知的 opaque 秘密、跨字段拆分的值、任意多层编码和加密值不在检测范围内；因此诊断策略从根本上不记录原始值。

---

## SSH、自签证书与故障排查

- **自签 HTTPS 证书**：雷池管理端常见自签证书。优先通过 Node 24 原生 `--use-system-ca` 或 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` 信任证书，仅在确有需要时对特定实例启用 `--insecure`。
- **SSH Agent 与私钥回退**：当环境变量 `SSH_AUTH_SOCK` 存在（如 macOS `launchd`）但 Agent 中只有其他无关密钥或 socket 已失效时，程序会自动探测连通性并通过 `ssh2` `authHandler` 无缝回退到本地 `~/.ssh/id_{ed25519,ecdsa,rsa}`。交互式私钥密码输入保持禁用。
- **`known_hosts` 校验**：支持普通主机、`[host]:port`、逗号列表、哈希 `|1|...` 条目与 `@revoked` 撤销标记（全文件扫描，撤销优先），绝不自动信任未知主机。
- **HTTP 200 `{ err }` 业务错误**：雷池许多接口在业务失败时仍返回 HTTP `200`，并在 JSON 中附带非空 `err` 字段；本服务会自动将其识别为错误，而 `{ err: null, msg: "..." }` 视为正常。

---

## 文档与开发

开发使用最新稳定 Node.js 24 LTS 与锁定的原生 TypeScript 编译器。运行时最低支持
Node.js 24.0.0，Node 类型定义保持在 24.x。工具链、CI 与依赖维护策略见
[测试与供应链文档](docs/testing-and-performance.md#toolchain--runtime-policy)。

| 文档                                                               | 说明                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------ |
| [docs/architecture.md](docs/architecture.md)                       | 信任边界、SSH 隧道机制、雷池双层响应与 Code Mode 隔离        |
| [docs/api-audit.md](docs/api-audit.md)                             | 256 个 SafeLine WAF 操作的完整分级审计表（含 20 项历史接口） |
| [docs/testing-and-performance.md](docs/testing-and-performance.md) | 质量门禁、供应链审计、覆盖率与实测性能基准                   |
| [SECURITY.md](SECURITY.md)                                         | 漏洞反馈流程与安全模型概要                                   |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                 | 开发环境、测试覆盖率门槛与提交流程                           |
| [CHANGELOG.md](CHANGELOG.md)                                       | 版本变更记录                                                 |

验证本地源码时，请按贡献指南完成[环境配置](CONTRIBUTING.md#development-setup)和[提交前检查](CONTRIBUTING.md#quality--security-gates)。

## 许可证

基于 [Apache License 2.0](LICENSE) 开源，第三方依赖声明见 [NOTICE](NOTICE)。
