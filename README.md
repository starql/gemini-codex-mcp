# Gemini–Codex MCP

An MCP server that connects Google Gemini to OpenAI Codex on your Mac. Browse allowlisted Git repositories, run coding tasks in the background, and retrieve Git diffs and test results.

用 Gemini 网页查看 Mac 上的测试仓库，也可以让 Gemini 给本机 Codex 派个小任务。Gemini 连到你的 Cloudflare Worker，Worker 把工具请求转给 Mac 上正在运行的 Agent。项目目录和写权限都在 Mac 上管理。

**当前是个人试用版。** 已在隔离仓库 `demo` 验过只读、异步派单、查回结果和换对话续跑。先只接没有敏感信息的测试仓库，准备好后再开启写权限。后续接入正式项目之前，仍需补齐一次性写入授权、带身份核验的遗留进程清理，以及 OAuth 签名与静态 Bearer 凭据的隔离。工具会把选中的代码片段、差异和脱敏结果经 Worker 返回 Gemini。

做完改动后，可以用本机的 `ais-handoff` 把同一份 Git 改动和测试结果手动送给 AI Studio 普通 Chat 复审。[Codex–AI Studio Handoff](https://github.com/starql/codex-ai-studio-handoff)

## 准备什么

- 一台 Mac、Node.js **24.5+** 和 Git。现有安装用 Node **24.22.2** 测过。Agent 和 Worker 的源码没有第三方运行依赖，部署时 `npx` 会单独调用 Wrangler。
- 一个自己的 Cloudflare 账户，一个能在 Gemini 网页添加自定义关联应用的账号。入口、地区和账号条件看 [Gemini 官方说明](https://support.google.com/gemini/answer/17209137)。
- 本机可用的 Codex CLI 和已登录的 Codex 会话。只读阶段可以先跳过 Codex 登录，开启派单前再确认。
- `ais-handoff` 提供的共享敏感规则，默认放在 `~/.ai-workbench/rules/sensitive.json`。[查看规则文件](https://github.com/starql/codex-ai-studio-handoff/blob/main/rules/sensitive.json)

下面的命令按项目放在 `~/GY_Projects/mini-mcp` 编写。**已经部署好的人直接看「第一次在 Gemini 用」和「管理目录」。**

首次下载时，把两个项目放在同一个父目录，后面的命令就能找到共享规则。已经有任一项目时，只克隆缺少的那个。

```sh
mkdir -p ~/GY_Projects
git clone https://github.com/starql/gemini-codex-mcp.git ~/GY_Projects/mini-mcp
git clone https://github.com/starql/codex-ai-studio-handoff.git ~/GY_Projects/ais-handoff
```

## 1. 部署一个独立的 Worker

```sh
node --version
git --version
cd ~/GY_Projects/mini-mcp/worker
cp -n wrangler.example.toml wrangler.toml
npx wrangler whoami
```

如果 Wrangler 提示未登录，手动执行 `npx wrangler login`。打开 `wrangler.toml`，确认 `name` 是独立的测试 Worker 名，比如 `mini-mcp`。`cp -n` 会保留已有文件，所以一定要看一眼实际配置。保留模板里的 `DEVICE_HUB` 绑定和迁移配置。确认名称和账户后，用 `npx wrangler deploy` 做首次部署。已经有这个 Worker 时，可以跳过首次部署。

接着在同一个 `worker` 目录依次执行下面四条命令。Wrangler 会提示输入对应值，输入时屏幕上的掩码是正常的。修改 Secret 也会发布 Worker 版本。[Cloudflare Secrets 文档](https://developers.cloudflare.com/workers/configuration/secrets/)

```sh
npx wrangler secret put DEFAULT_DEVICE_ID
npx wrangler secret put DEFAULT_DEVICE_TOKEN
npx wrangler secret put AGENT_KEY
npx wrangler secret put OAUTH_PIN
```

| Secret | 填什么，在哪里用 |
| --- | --- |
| `DEFAULT_DEVICE_ID` | 设备名，8–64 位字母、数字、下划线或连字符。Mac 的 `deviceId` 和 Gemini 的 MCP 地址要用同一个值。 |
| `DEFAULT_DEVICE_TOKEN` | 用 `openssl rand -hex 24` 单独生成一个随机值，只保存在 Cloudflare Secret 或你的密码管理器里。现行 Worker 也接受它作为直连凭据，Gemini 网页走 OAuth，无需填这个值。 |
| `AGENT_KEY` | 再独立生成一个随机值。填入 Cloudflare Secret 和 Mac 配置的 `agentKey`，两边必须完全一致。 |
| `OAUTH_PIN` | 你自己设置并保存的授权口令。Gemini 跳转至授权网页时，由你手动输入。Mac 配置无需填写。 |

将下方占位域名换成 Wrangler 显示的 Worker 地址。`/health` 返回 `ok: true` 说明 Worker 已上线。它不会检查 Secret 是否配齐，也不会检查 Mac 是否在线。

```sh
curl -sS https://worker.example.invalid/health
```

## 2. 配置并启动 Mac Agent

已有 `ais-handoff` 的共享规则就直接用。下面的命令会保留已存在的配置文件和规则。

```sh
cd ~/GY_Projects/mini-mcp
mkdir -p ~/.ai-workbench/rules
cp -n ../ais-handoff/rules/sensitive.json ~/.ai-workbench/rules/sensitive.json
cp -n config/mini-mcp.example.json ~/.ai-workbench/mini-mcp.json
chmod 600 ~/.ai-workbench/mini-mcp.json
nano ~/.ai-workbench/mini-mcp.json
```

只需要先填这几项：

| 字段 | 怎么填 |
| --- | --- |
| `workerUrl` | Worker 的 HTTPS 根地址，形如 `https://worker.example.invalid`。不要追加 `/health`、`/u/…` 或查询参数。 |
| `deviceId` / `agentKey` | 对应 Worker 的 `DEFAULT_DEVICE_ID` / `AGENT_KEY`。 |
| `projects.demo.path` | 你的无敏感测试 Git 仓库的绝对路径。测试 Git 状态或派单时，必须填仓库根目录。用 `/Users/...`，JSON 中的 `~` 不会自动展开。 |
| `projects.demo.allowCoder` | 建议先用 `false` 验证只读；准备试跑派单时改成 `true`，然后重启 Agent。 |
| `engines.codex.command` | 模板指向 ChatGPT.app 内置的 Codex 二进制。如果这个路径在你机器上不存在，可填 PATH 里的 `codex` 或实际二进制绝对路径。 |

如果没有可以挂载的测试仓库，可以在项目父目录下新建一份完全独立的。复制最后一行打印的绝对路径到 `projects.demo.path`。刚 `git init` 也可以试只读和派单，Git 基线可能显示 `null`。

```sh
mini_demo="$(mktemp -d "$HOME/GY_Projects/mini-mcp-demo.XXXXXX")"
git init -b main "$mini_demo"
printf '# mini-mcp 测试仓库\n' > "$mini_demo/README.md"
printf '%s\n' "$mini_demo"
```

启动前先确认 `node --version` 合适。若 Mac 通过本机代理访问 Cloudflare，在启动 Agent 的同一终端设置自己的 `HTTPS_PROXY`（已有就复用），并启用 `NODE_USE_ENV_PROXY=1`。[Node 代理配置说明](https://nodejs.org/api/cli.html#node_use_env_proxy1)

```sh
cd ~/GY_Projects/mini-mcp
NODE_USE_ENV_PROXY=1 node agent/agent.mjs
```

使用 `fnm` 管理 Node 时，也可以用 `NODE_USE_ENV_PROXY=1 fnm exec --using=24.22.2 node agent/agent.mjs`。看到 `mini-mcp Agent 已连接。` 表示 Mac 已连上。这个前台方式需要保持终端和 Mac 在线。要停止按 `Ctrl+C`，先等正在执行的任务结束。若先前用后台方式启动，请先从原启动方式停止旧实例，避免两份 Agent 同时运行。

## 3. 连接 Gemini 并试一次

在 Gemini 网页里打开「设置 → 关联应用」，添加自定义应用。填入以下格式的地址，把域名和设备 ID 换成自己的：

```text
https://worker.example.invalid/u/YOUR_DEVICE_ID/mcp
```

地址只包含域名、设备 ID 和 `/mcp`。跳转授权页后填刚才设置的 `OAUTH_PIN`。授权完成后可在对话中用 `@` 选中这个应用。[Gemini 添加自定义应用的步骤](https://support.google.com/gemini/answer/17209137)

按这四步做一次小验收：

1. **先只读。** 发「请用 `repo_list` 查项目，看看 `demo` 的 README 和 Git 状态，给一个小修改方案，先不要派单。」读代码优先用 `code_search` 定位，再用 `file_read` 按行读取。
2. **同意后派单。** 只试读时保持 `allowCoder: false`。要试修改，改成 `true` 并重启 Agent，然后说「同意，在 `demo` 只改方案提到的文件并运行指定检查。拿到 `job_id` 就结束本轮，不提交或推送。」Gemini 应先回任务号，任务在 Mac 后台继续。结束时 Agent 会输出带响铃字符的提示，并在 macOS 尝试弹出通知。
3. **完成后查一次。** 回原对话发「查」。查 `coder_check` 的状态、退出码、`last_message` 和实际 Git 差异。成功时默认省略日志，失败或超时默认返回最近 15 行脱敏日志；必要时可显式传 `tail_lines`。自动附带的 diff 有 4,000 字符预算，含 `diff_stat` 概览。要看某个已跟踪文件更长的 diff，用 `git_inspect` 按 `path` 查；新文件看状态清单，再用 `file_read` 读正文。任务若仍在跑，稍后手动查一次即可。
4. **换对话接着做。** 新对话里说「先用 `repo_list` 查看 `demo` 的 `recent_jobs`，找上一单的 `resume_id`，复用同一项目和引擎继续。」只有 Codex 返回了可提取的会话 ID 才能续跑。收到 `context_hint` 时，可以做完当前步骤再换对话。

Mini MCP 按项目统计读文件、搜代码、Git 检查和已结束任务的回传。累计达到 128 KiB 且有至少 12 个不同回传，或达到 256 KiB 且有至少 3 个单条 16 KiB 以上的回传时，会提示一次。同一结果去重。重复查询同一任务时，只补计较大返回相对旧返回多出的字节。项目连续 60 分钟没有此类回传后重新统计。这是工具流量提醒，Gemini 的实际上下文和用量请以 Gemini 为准。

应用提供 7 个工具。`repo_list` 列项目或目录，`file_read` 读文件，`code_search` 找代码，`git_inspect` 看 Git，`coder_start` 派单，`coder_check` 查结果，`coder_stop` 停止正在执行的任务。停止任务会保留已经发生的文件改动。默认派单只能修改和验证。需要任务在验收后本地提交时，为项目配置下方的 `commitBranch`。

### 给这一单选 Codex 模型和档位

直接对 Gemini 说「这单用 GPT‑6.2 Sol，推理 High，速度 Ultrafast」，它会把对应值填进 `coder_start` 的 `model`、`reasoning_effort` 和 `service_tier`。不指定时，模型交给 Codex 自己选择，推理默认 `high`，速度默认请求 `ultrafast`。续跑时也可以单独给这一单指定档位。

速度可以选 `standard`（标准）、`fast`（快速）或 `ultrafast`（超快）。超快取决于模型和账号是否支持，消耗额度也可能更高。选的模型没有超快时，可明确指定快速或标准。`coder_start` 和 `coder_check` 的 `codex_options` 记录的是请求值。只有本轮 Codex 用量记录里查到模型时，`coder_check` 才会额外显示实际模型 `model`。

## 管理目录、权限和进度

编辑 `~/.ai-workbench/mini-mcp.json`，把示例里的 `docs_test` 条目加到现有的 `projects` 对象里，并保留其他条目。

```json
{
  "docs_test": {
    "path": "/Users/your-name/GY_Projects/docs-test",
    "allowCoder": false
  }
}
```

- 条目名就是 Gemini 里说的项目别名。用字母、数字、连字符或下划线，首字符用字母或数字。一个仓库一个条目，方便按项目控制权限。
- `false` 可以列目录、读文件、搜代码和看 Git，`true` 还允许调用 Codex 做修改和验证。要撤下目录，删掉对应条目。
- 可选的 `"commitBranch": "codex/example-task"` 允许 Codex 在该项目已检出的指定任务分支上执行本地 `git add` 和 `git commit`。它需要 `allowCoder: true`、支持自定义权限配置的 Codex CLI，以及仓库自有的 `.git` 目录。派单时写清要提交的文件和必须通过的门禁。其他分支使用普通工作区权限。沙盒里的命令仍禁用网络。
- 保存后重启 Mac Agent，再让 Gemini 跑 `repo_list` 确认。原有 Gemini 连接和 Worker 可以继续用。也可以让本机 Codex 帮你编辑这份 JSON 和重启 Agent。
- 本地任务记录在 `~/.ai-workbench/run/mini-mcp-jobs.json`，权限为 `0600`，最近保留 50 条。记录含任务元数据、会话绑定和脱敏日志尾部。重启时仍记录为执行中的任务会标成失败。
- `repo_list({ project })` 和 `git_inspect({ project })` 最多可返回 3 条最近已完成的任务摘要。仓库根目录若有能安全读取的 `PROJECT_MAP.md` 或 `项目活地图.md`，`repo_list` 会给出路径提示，方便新对话找入口。

## 卡住了怎么办

| 看到什么 | 先查什么 |
| --- | --- |
| 找不到「自定义」入口或提示必须关联账号 | 用 Gemini 网页，检查登录账号、地区和活动记录设置是否满足官方条件。地址结尾应为 `/mcp`。用页面跳转出来的授权页输入 PIN。 |
| 忘了授权口令 | 在 `worker` 目录对目标 Worker 重新执行 `npx wrangler secret put OAUTH_PIN` 设置新口令，然后重新连接授权。不要把口令发到聊天里。 |
| `/health` 正常，Gemini 报 Agent 暂不可用 | 在 Mac 上确认 Agent 出现「已连接」，设备 ID 与 Worker 一致。Mac 睡眠、Agent 停止或本机代理不可用时，Worker 仍可能正常响应 `/health`。 |
| 连不上或日志反复出现关闭码 `1006` | 检查启动 Agent 的终端是否加载了代理，Node 版本是否正确。`1006` 只表示连接异常中断，Worker 地址、设备 ID 或凭据填错也值得排查。若 MCP 路径返回 `503`，检查四个 Secret 和 `DEVICE_HUB` 绑定。 |
| 提示配置读取失败或缺少共享规则 | 检查 JSON 是否有效、路径是否存在，以及敏感规则是否在 `~/.ai-workbench/rules/sensitive.json`。如果用了 `AI_WORKBENCH_DIR`，规则也要在那个目录下。 |
| 查不到新目录或不能派单 | 检查 `projects` 的别名和绝对路径，保存后重启 Agent。派单需要 `allowCoder: true`。Git 检查和派单要求路径是仓库根目录。 |
| 派单没跑起来，或返回 `failed` / `timeout` | 用 `coder_check` 看脱敏错误和日志尾部。检查配置里的 Codex 二进制是否存在、Codex 是否已登录，以及项目验证命令能否在 Mac 运行。一个仓库同时只跑一个 coder 任务。 |
| 没收到系统通知 | 检查 Mac 通知设置。后台重定向到文件时，响铃字符可能只进日志。确认任务已结束后，可直接在 Gemini 查一次。 |
| 没拿到 `resume_id` 或新对话续不上 | 让 Gemini 显式看同一个 `project` 的 `recent_jobs`，并确认引擎相同。若上一单没有可用会话 ID，就从项目摘要和当前 Git 状态继续。 |

排障时只分享脱敏后的状态码、关闭码、任务号或工具报错。授权口令、直连 Token、Agent Key 和可能带口令的反连地址留在本机。

## 本地自测

在 mini-mcp 项目目录，用同一个 Node 版本运行：

```sh
node --check worker/worker.mjs
node --check agent/agent.mjs
node --check test/worker-oauth.test.mjs
node --check test/agent.test.mjs
node --test test/*.test.mjs
```

测试使用内存实现、临时 Git 仓库和模拟 Codex，适合改代码后快速检查。真实 Cloudflare、Gemini 网页授权、Mac 弹窗和 Codex 实际执行，按上面的步骤单独验收。
