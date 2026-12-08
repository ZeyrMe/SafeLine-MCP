# SafeLine MCP（非官方）

> **非官方声明**：本项目为独立的第三方 SafeLine（雷池 WAF）Model Context Protocol (MCP) 集成实现，与长亭科技（Chaitin Tech）**无任何官方关联、背书或维护关系**。禁止使用雷池/长亭官方 Logo 或冒充官方维护者。

[English Documentation (README.md)](README.md) · [架构与信任边界](docs/architecture.md) · [236 项 API 审查表](docs/api-audit.md) · [安全策略](SECURITY.md)

SafeLine MCP 通过标准 **MCP STDIO** 将 AI 助手连接到任意数量的雷池 WAF 实例，支持公网 HTTPS 直连、回环地址 HTTP 以及内置进程内 SSH 隧道。项目采用 Cloudflare **Code Mode** 搜索与执行模型（仅暴露 `instances`、`search`、`execute` 三个工具），并在隔离的 **QuickJS WebAssembly** 沙箱（`@earendil-works/pi-codemode`）中执行模型代码。

## 核心特性

- **仅三个工具**：`instances`、`search`、`execute`，大幅降低 `tools/list` 上下文占用，同时覆盖全部已审查 API。
- **默认只读**：所有实例默认 `--permission readonly`；只有显式设置 `full` 时才允许执行白名单内的写入操作。
- **236 项接口逐条审查**：针对雷池 `v9.4.7` Swagger 全部 236 个操作建立静态白名单（`readonly` / `full` / `denied`），在任何模式下均禁止访问 Token、用户、认证源密钥、TOTP、许可证、私钥证书、SSRF 及二进制下载接口（详见 [docs/api-audit.md](docs/api-audit.md)）。
- **多实例与自动 SSH 隧道**：通过可重复的 `--instance` JSON 参数连接多套实例；内置 `ssh2.forwardOut` 隧道（不监听本地端口、不调用外部 `ssh` 进程、不开启远端 shell）。
- **强沙箱与传输隔离**：QuickJS WASM Worker 线程隔离（`60s` 超时、`64 MiB` 内存上限、全局最多 `4` 个活跃 Worker、单次 `execute` 最多 `50` 次请求 / `4` 并发）、仅宿主注入 `X-SLCE-API-TOKEN`、严格校验 `known_hosts` / SHA-256 指纹、响应体 `4 MiB` 流式硬上限。

## 兼容矩阵

| 组件                | 支持基线                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| 雷池 WAF (SafeLine) | 基于 `v9.4.7` Swagger 2.0（`156` 路径、`236` 操作、`270` 定义）审查；支持 Swagger 2.0 与 OpenAPI `3.x` 自动发现 |
| Node.js             | `>= 24.0.0`（Node 24 LTS）                                                                                      |
| 包管理器            | `pnpm@12.26.0`（冻结锁文件与供应链安全策略）；最终用户兼容 `npm` / `npx`                                        |
| 操作系统            | Linux、macOS、Windows                                                                                           |
| MCP 传输            | STDIO（`@modelcontextprotocol/sdk` `1.32.2`）                                                                   |

## 安装与使用

> **发布前提示**：正式发布到 npm 前，请先将示例与 `package.json` 中的 `@<owner>/safeline-mcp` 替换为维护者实际拥有的 npm scope。

### 单实例模式（默认 `readonly`）

```bash
export SAFELINE_TOKEN="<your-safeline-api-token>"
npx -y @<owner>/safeline-mcp --url https://waf.example.com:9443
```

### 多实例与 SSH 隧道混合配置

```bash
export WAF_HK_TOKEN="<hk-token>"
export WAF_US_TOKEN="<us-token>"
npx -y @<owner>/safeline-mcp \
  --instance '{"name":"hk","url":"https://127.0.0.1:9443","ssh":"admin@hk.example.com","tokenEnv":"WAF_HK_TOKEN","insecure":true}' \
  --instance '{"name":"us","url":"https://waf.example.com:9443","tokenEnv":"WAF_US_TOKEN","permission":"full"}'
```

## CLI 参数说明

### 单实例参数

| 参数                       | 默认值           | 说明                                                                                                                                                                 |
| -------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--url <url>`              | 必填             | 绝对 `http://` 或 `https://` 管理端地址（禁止 query、fragment 和 userinfo）。未启用 `--ssh` 时，明文 `http://` 仅允许回环地址（`127.0.0.0/8`、`localhost`、`::1`）。 |
| `--name <name>`            | `default`        | 实例名称（`[a-zA-Z0-9._-]{1,64}`）。                                                                                                                                 |
| `--token-env <envVar>`     | `SAFELINE_TOKEN` | 存放 `X-SLCE-API-TOKEN` 的环境变量名称（禁止直接在命令行传入 Token）。                                                                                               |
| `--permission <level>`     | `readonly`       | `readonly` 或 `full`。                                                                                                                                               |
| `--ssh <user@host[:port]>` | -                | 可选 SSH 隧道（默认端口 `22`；IPv6 需加方括号，如 `admin@[::1]:2222`）。指定后目标 `--url` 从 SSH 服务端所在网络解析并连接。                                         |
| `--ssh-key <path>`         | -                | 可选私钥路径（支持 `~`）。未指定时依次尝试 `SSH_AUTH_SOCK` 和 `~/.ssh/id_{ed25519,ecdsa,rsa}`。                                                                      |
| `--ssh-fingerprint <fp>`   | -                | 可选 OpenSSH `SHA256:...` 主机密钥指纹；未指定时匹配系统 `known_hosts`，拒绝未知主机。                                                                               |
| `--insecure`               | `false`          | 仅跳过当前实例的 HTTPS 证书校验（会在 `stderr` 输出风险警告，不影响 SSH 主机验证）。                                                                                 |
| `--swagger-url <url>`      | 自动发现         | 可选同源 Swagger/OpenAPI JSON 路径或同源完整 URL 覆盖。                                                                                                              |

### 多实例参数

- `--instance <json>`（可重复传入，与单实例参数互斥）：JSON 对象支持 `name`、`url`、`tokenEnv`、`permission`、`ssh`、`sshKey`、`sshFingerprint`、`insecure`、`swaggerUrl`。启动时严格拒绝未知字段、重复实例名或缺失 Token。

## MCP 客户端配置示例

> 说明：以下配置均符合对应客户端的标准 `command` / `args` / `env` MCP 格式，并已在本地通过完整 MCP STDIO 协议握手与端到端测试验证。

### Claude Code / Codex（`mcpServers` JSON）

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@<owner>/safeline-mcp",
        "--instance",
        "{\"name\":\"hk\",\"url\":\"https://127.0.0.1:9443\",\"ssh\":\"admin@hk.example.com\",\"tokenEnv\":\"WAF_HK_TOKEN\",\"insecure\":true}",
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

### Zed（`settings.json` 中的 `context_servers`）

```json
{
  "context_servers": {
    "safeline": {
      "command": {
        "path": "npx",
        "args": ["-y", "@<owner>/safeline-mcp", "--url", "https://waf.example.com:9443"],
        "env": {
          "SAFELINE_TOKEN": "<token>"
        }
      }
    }
  }
}
```

### PI（`~/.pi/agent/mcp.json`）

```json
{
  "mcpServers": {
    "safeline": {
      "command": "npx",
      "args": [
        "-y",
        "@<owner>/safeline-mcp",
        "--url",
        "https://waf.example.com:9443",
        "--permission",
        "readonly"
      ],
      "env": {
        "SAFELINE_TOKEN": "<token>"
      }
    }
  }
}
```

## 工具说明

1. **`instances()`**：返回所有实例的 `{ name, status, permission, docsStatus, availableOperations, error? }`，绝不返回 Token 或内部地址。
2. **`search({ instance?, code, truncate? })`**：在无网络权限的 QuickJS WASM 沙箱中执行 JS 异步函数体，通过 `await safeline.schema()` 检索和筛选已授权 API schema。
3. **`execute({ instance?, code, truncate? })`**：在 QuickJS WASM 沙箱中通过 `await safeline.request({ method, path, query?, body?, headers? })` 调用已授权 API。路径必须是规范 API 路径（例如 `/api/open/events`），单实例可省略 `instance`，多实例必须指定。

## SSH、自签证书与故障排查

- **SSH Agent 与私钥**：未传 `--ssh-key` 时自动尝试 `SSH_AUTH_SOCK` 及 `~/.ssh/id_ed25519`、`~/.ssh/id_ecdsa`、`~/.ssh/id_rsa`；禁用交互式密码输入提示。
- **主机验证（`known_hosts`）**：支持标准主机条目、`[host]:port`、逗号分隔主机模式、哈希条目（`|1|...`）和 `@revoked` 撤销标记；若需固定主机指纹，可通过 `--ssh-fingerprint SHA256:...` 指定，系统不会自动信任或写入新主机。
- **自签证书**：雷池管理端常见自签 TLS 证书，推荐通过 `NODE_EXTRA_CA_CERTS` 信任 CA，或仅在需要的实例上启用 `--insecure`。
- **HTTP 200 业务错误**：雷池部分接口在失败时返回 HTTP `200` 且响应 JSON 中含非空 `err` 字段；本服务会准确识别并报错，而仅含 `msg` 且无 `err` 的响应视作正常。

## 开发与验收

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run check        # Biome 格式/Lint + tsc + knip + Vitest 覆盖率
corepack pnpm run test:e2e     # STDIO 与传输端到端测试
corepack pnpm run build        # 编译生成 dist/
corepack pnpm run verify:pack  # 在干净临时目录安装本地 tarball 并验证 MCP STDIO 握手
```

## 许可证与声明

本项目基于 [Apache License 2.0](LICENSE) 开源，第三方依赖版权声明见 [NOTICE](NOTICE)。
