# MemoryDock

[English](README.md) · [本地安装](docs/INSTALL.zh-CN.md) · [云端自托管](docs/cloud-self-hosting.zh-CN.md) · [开源许可证](LICENSE)

MemoryDock 是面向 AI Agent 的本地记忆工具。Codex、Claude Code、Cursor 等 MCP 客户端可以共享同一本存放在你电脑上的笔记。Agent 提议保存的记忆需要先由你在管理界面审核。Markdown 文件是原始数据，LanceDB 本地索引用于检索。

MemoryDock 原样保存提交的正文。纯文本也是合法的 Markdown，但只有 Agent 或编辑器写入标题、列表等语法时，页面才会显示相应结构。管理界面同时支持结构化 Markdown 和旧的纯文本笔记。内容列表采用摘要卡片，界面默认英文，可切换为中文并记住选择。

本地模式仅监听回环地址，无需账号。云端个人模式支持多台设备连接你的自托管 HTTPS 服务。向量计算可使用本地 Ollama 或你配置的 OpenAI 兼容服务。使用云端向量服务时，待向量化的文本会发送给该服务。

## 从 GitHub 安装

需要 Node.js 22 或 24 LTS、npm、Git，以及一个向量模型服务。如果希望完全本地运行，可先安装 Ollama 并拉取 `nomic-embed-text`。

```sh
git clone https://github.com/liam61-hub/memorydock.git
cd memorydock/server
npm ci
npm pack
npm install -g ./memorydock-2.2.0.tgz
memorydock init
memorydock doctor
```

`npm pack` 会输出实际生成的文件名；版本不同时，请在安装命令中使用该文件名。`memorydock init` 会先验证向量服务，再保存配置。Windows 用户在普通 PowerShell 中执行一次 `memorydock service install`；此后 MCP 客户端连接时会在后台启动服务。也可手动运行 `memorydock serve`，然后打开 <http://127.0.0.1:40889/>。

Windows、macOS、Linux 安装及各 Agent 的连接方法见[中文安装指南](docs/INSTALL.zh-CN.md)，英文版本见 [Installation](docs/INSTALL.md)。

## 自托管云端个人模式

按 [Compose 部署指南](docs/cloud-self-hosting.zh-CN.md) 启动 MemoryDock 和 HTTPS 代理。登录管理台并为设备创建令牌，使用 `memorydock profile add cloud --url <https-origin>` 绑定设备，再运行 `memorydock mcp --profile cloud`。两种模式之间可导入和导出 Markdown 笔记。

## 向量模型配置

`memorydock init` 会交互式配置向量服务：

- **OpenAI** — Base URL `https://api.openai.com/v1`，模型 `text-embedding-3-small`（1536 维），使用你的 API Key。
- **Ollama** — 完全本地、零外部调用：`ollama pull nomic-embed-text`（768 维），Key 可填任意值。
- **任意 OpenAI 兼容服务** — 填写你的 Base URL、模型及真实维度。

`EMBEDDING_BASE_URL`、`EMBEDDING_API_KEY`、`EMBEDDING_MODEL`、`EMBEDDING_DIM` 可覆盖已保存的配置，`EMBEDDING_MAX_RETRIES`（默认 `3`）控制重试次数。更换不同维度的模型需执行 `memorydock reembed --yes --backup`。完整配置说明见[安装指南](docs/INSTALL.zh-CN.md#向量模型配置)。

## 主要功能

- 通过 `search_memory`、`list_memories`、`propose_memory`、`push_memory` 和 `update_memory` 在多个 MCP 客户端之间共享记忆。
- Agent 自行提议的记忆需先审核；你明确要求保存或修改时可以直接写入。
- 原始笔记保存在 `~/.memorydock/notes/`，可重建的检索索引保存在 `~/.memorydock/index/`。
- 可用 `memorydock export <目录>` 导出 Markdown。

MemoryDock 不录制完整对话或发送遥测。本地模式使用无认证的回环 API。云端个人模式的账号、设备令牌记录和笔记保存在你的自托管服务上，设备令牌可在管理台撤销。

## 项目结构

| 目录 | 内容 |
| --- | --- |
| `server/` | 命令行、本地及云端 API、MCP 适配器、管理台和测试 |
| `site/` | 中英文静态产品网站 |
| `docs/` | 安装指南 |

## 参与开发

```sh
cd server
npm ci
npm run lint
npm run typecheck
npm test
npm run build:admin
npm run build
```

欢迎通过 [GitHub Issues](https://github.com/liam61-hub/memorydock/issues) 反馈问题和建议。参与贡献请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；报告安全问题请阅读 [SECURITY.md](SECURITY.md)。

项目采用 [Apache-2.0](LICENSE) 许可证。
