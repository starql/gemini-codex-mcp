# Gemini Codex MCP

**在 Gemini 网页讨论方案，让 Mac 上的 Codex 改代码、跑测试，再回到同一段对话审查 Git 差异。**

A self-hosted MCP server for Google Gemini and OpenAI Codex CLI. Search local folders and Git repositories, run background coding tasks on a chosen Mac, and review the actual changes and command exit codes in Gemini.

[下载 v2.4.0 安装包](https://github.com/starql/gemini-codex-mcp/releases/download/v2.4.0/mini-mcp-2.4.0.zip) · [安装指南](docs/setup.md) · [日常管理与排障](docs/operations.md) · [MIT 许可](LICENSE)

**v2.4 支持派单前检查、指定文件本地提交、按任务联网和自动超时。** 支持普通目录和多个仓库的共同父目录。 你在自己的 Mac 上决定哪些目录可浏览、可派只读评审、可读写开发。无需给父目录初始化 Git。

## 用起来是什么样

假设你在家里有一台叫 `desk` 的 Mac，上面有一个叫 `demo` 的 Git 仓库。关联后，在 Gemini 里选中这个自定义应用，分三次说就行。

**第一步，先看方案。**

> 看看 desk 上的 demo。找到加法函数和对应的测试，告诉我还缺哪些边界用例。先别派单。

**第二步，确认后才改。**

> 同意。用 implement 模式交给 Codex，只补一条正负数相加为零的测试，运行 node --test。不要提交或推送。拿到任务号就停，别轮询。

**第三步，Mac 提醒完成后再查。**

> 查一次刚才的任务。对照实际 diff 和测试结果，告诉我改了什么、哪些检查通过了、还有什么没验证。

任务在 Mac 上运行。你可以关掉 Gemini 页面，但要让 Mac 保持唤醒、联网，且 Agent 正在运行。Agent 会输出终端提示并尝试发送系统通知。**它不会自动唤醒 Gemini**，回来发一句「查」即可。如果派单没有回音，先按原请求号查，别直接再派一遍。

## 代码跑在哪里

```text
Gemini 网页或移动端
        │  MCP / HTTPS + OAuth
        ▼
Cloudflare Worker ─── 按设备名转发 ───┬── desk    → 本机 Agent → demo、web
                                    └── laptop  → 本机 Agent → docs
```

- **Gemini** 读必要的代码片段，整理需求、派单和审查。网页不写整段代码、不轮询是给模型的指引，服务端无法强制网页遵守。
- **Worker** 提供统一的 `/mcp` 入口。每台 Mac 主动建立加密 WebSocket 连接，不用在路由器上开放入站端口。选中的电脑不在线时，任务不会转给另一台。
- **Agent** 按本机白名单访问目录，调用这台 Mac 上的 Codex CLI。任务记录留在本机。读出的代码、任务描述、差异和脱敏结果会经 Worker 传输，请只开放允许这样处理的项目。

本项目内部名称为 `mini-mcp`。Agent 和 Worker 源码只用平台内置能力，部署时使用 Wrangler。Mini MCP 不要求填写 Gemini API Key，也不自动操作浏览器。Gemini、Codex 和 Cloudflare 各自的使用限制仍适用。

## 从零开始

需要 macOS、Node.js 24.5+、Git、Cloudflare 账户和能添加自定义应用的 Gemini 账号。运行编码任务还需要已登录的 Codex CLI。请先在 [Google 官方说明](https://support.google.com/gemini/answer/17209137?hl=en) 核对账号、地区和语言要求。

1. 下载上面的安装包，解压后保留并排的 `mini-mcp` 和 `ais-handoff` 目录。后者只提供共享脱敏规则与许可证。
2. 跟着 [安装指南](docs/setup.md) 创建独立 Worker、配对第一台 Mac，并建立一个无敏感数据的测试仓库。
3. 在 Gemini 网页添加 `https://你的-Worker-域名/mcp`，用你自己设置的授权口令完成关联。地址中不要放密钥。
4. 先验证只读访问，再把测试项目改为 `write`，尝试上面三句话。

已有部署请先看 [升级与回退](docs/setup.md#升级与回退)。2.1 的 Worker 可以继续使用，升级本机 Agent 即可管理目录权限。

> [!IMPORTANT]
> 同一个入口可以让多个 Gemini 账号分别授权。**每个已授权的账号都可以访问全部已登记设备和它们开放的项目，也能查看或停止其他账号发起的任务。** 设备名只决定请求发到哪里。需要互相隔离时，请分开部署 Worker，使用不同凭据和不同项目白名单。

## 谁来决定能不能写

在已配对的 Mac 上，进入 `mini-mcp` 目录。比如你有个 `~/Projects` 文件夹，希望 Gemini 能把里面的开发任务交给 Codex。

```sh
node agent/setup.mjs project set work write "$HOME/Projects"
node agent/setup.mjs project list
```

配置在空闲后的下一次项目请求生效。让 Gemini 查 `repo_list`，看到 `work` 的 `access` 为 `write` 就可以派单。**给父目录授权会覆盖整个子树**，包括以后新增的目录。只想开放一个项目时，把路径换成那个项目的目录。

想改成只读评审，运行 `node agent/setup.mjs project access work review`。只浏览用 `read`，取消登记用 `node agent/setup.mjs project remove work`。详见 [本机权限管理](docs/operations.md#在本机管理项目权限)。

## 派单前要看什么

明确要求的小修复和已经批准的方案，Gemini 简单说清解决什么问题、为什么这样改、预计有什么效果，就可以派单。新功能或有明显取舍时，先看推荐做法和风险再决定。只问「能不能做」不会授权写入。

技术要求由 Gemini 整理给 Codex。查单后默认只汇报实际效果、验证结果和剩余风险。想看细节，直接说「展开测试记录和差异」。删除数据、提交、推送和发布需要明确授权。Gemini 客户端可能仍会弹出工具权限提示。

## 什么时候让 Codex 动手

日常小改直接用 `implement` 即可。复杂需求可以先让 Codex 找证据、挑方案里的问题，改完再开一个独立会话评审。

| 模式 | 适合说的话 | Codex 权限 |
| --- | --- | --- |
| `research` | 找到涉及的入口和现有实现，列出文件位置 | 新会话，只读 |
| `critique` | 挑这个方案的漏洞，重点看兼容性 | 新会话，只读 |
| `implement` | 只改确认的文件，运行约定的检查 | 工作区可写，支持同项目续跑 |
| `review` | 独立对照改动和验收条件找问题，不做修复 | 新会话，只读 |

`read` 禁止派单，`review` 允许三种只读任务，`write` 才能派 `implement`。对话中的「等我确认」由模型遵守，不会在 Mac 上再弹一次批准框。

### 开发联网和本地提交

新项目默认离线，写入权限不包含提交。对一个已登记的 Git 仓库，可按需在 Mac 上执行以下两条独立的命令。

```sh
node agent/setup.mjs project access demo maintain
node agent/setup.mjs project network demo development registry.npmjs.org
```

现在可以说「检查 demo 上次的改动，验收通过后只把 README.md 提交到当前分支，不推送」。本地提交由 Agent 校验后直接调用 Git，不启动模型。所有已授权账号共享这些能力。详见[权限和派单检查](docs/operations.md#派单前检查与本地提交)。

## 七个工具

| 工具 | 用途 |
| --- | --- |
| `repo_list` | 空参数看设备。指定设备看项目，再指定项目看目录、正在执行的任务和最近进度 |
| `code_search` | 用正则定位代码，可限制路径和文件类型 |
| `file_read` | 按行读文本，默认 150 行，单次最多 1,000 行 |
| `git_inspect` | 查看工作区或用 `commit` 传入提交哈希读取历史补丁，支持按文件和分页审查 |
| `coder_start` | 异步启动任务，返回任务号 |
| `coder_check` | 按任务号或请求号查询，拿到摘要、命令退出码和任务结束时的差异 |
| `coder_stop` | 停止正在运行的任务，保留已发生的改动 |

**让 Gemini 直接审查已提交的代码**。告诉它仓库别名和提交哈希，要求用 `git_inspect` 读取 `commit_diff`。无需导出补丁或启动 Codex。用具体 Git 仓库别名，长补丁把 `next_offset` 作为下一次的 `offset`，直到返回 null。合并提交与第一父提交比较。`excluded_count` 非零时有文件被过滤，不能声称已审完全部文件。

**想比较分支？** 在 Gemini 里说「用 git_inspect 比较 feature 相对 main 从共同祖先开始的变化，按文件审查，别派单」。支持分支、标签、工作树、暂存栈、历史文件和逐行追溯。见[查询参数与示例](docs/operations.md#只读审查)。

**怎么看结果？** `done` 说明程序正常退出。还要核对实际测试数、退出码和未验证项。若 `workspace_drift` 为 `true`，说明任务结束后工作区又变了，需要对当前版本重新确认。普通目录没有统一的 Git 差异，跨仓改动请按各子仓库分别验收。详见 [查单和验收](docs/operations.md#查单和验收)。

## 常用入口

- [增加项目、电脑或 Gemini 账号](docs/operations.md#管理项目设备和账号)
- [设置 Mac 登录后自动启动](docs/operations.md#登录后自动启动)
- [控制回传长度、选择模型和档位](docs/operations.md#派单参数和额度)
- [手动交给 Antigravity App](docs/operations.md#手动交给-antigravity-app)
- [忘记口令、连不上、任务没回音](docs/operations.md#故障排查)
- [从源码安装与运行测试](docs/setup.md#从源码安装与运行测试)

如果只需要手动把变更和测试记录交给 AI Studio 普通聊天复审，可以单独使用 [Codex AI Studio Handoff](https://github.com/starql/codex-ai-studio-handoff)。
