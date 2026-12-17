# 安装 Gemini Codex MCP 2.4

[返回首页](../README.md) · [日常管理与排障](operations.md)

先用一台 Mac、一个 Worker 和一个测试仓库跑通。即使只有一台电脑，也建议使用新版多设备入口。已有部署请先看[升级与回退](#升级与回退)。

## 1. 准备文件

从 [Release](https://github.com/starql/gemini-codex-mcp/releases/tag/v2.4.0) 下载 `mini-mcp-2.4.0.zip` 并解压。GitHub 自动生成的 `Source code` 包不含共享规则，使用源码请先看[源码安装](#从源码安装与运行测试)。

在终端进入解压后的 `mini-mcp` 目录。下文命令默认从这个目录运行。使用 Node.js 24.5+，本版本用 24.22.2 验证。

```sh
node --version
git --version
mkdir -p "$HOME/.ai-workbench/rules"
cp -n ../ais-handoff/rules/sensitive.json "$HOME/.ai-workbench/rules/sensitive.json"
node -e 'JSON.parse(require("node:fs").readFileSync(process.env.HOME + "/.ai-workbench/rules/sensitive.json", "utf8"))'
```

最后一条命令成功时没有输出。`cp -n` 会保留已有规则。请勿将整个 `~/.ai-workbench` 目录放进 Git 或加入项目白名单。

## 2. 部署一个独立 Worker

先确认 Cloudflare 账户和 Worker 名称。**同名部署可能更新已有服务。** 打开 `worker/wrangler.toml`，为新服务选择未占用的 `name`。保留 `DEVICE_HUB` 绑定和迁移配置。

```sh
cp -n worker/wrangler.example.toml worker/wrangler.toml
nano worker/wrangler.toml
(cd worker && npx wrangler whoami)
```

若未登录，在 `worker` 目录执行 `npx wrangler login`。确认账户后部署。

```sh
(cd worker && npx wrangler deploy)
```

记下输出中的 HTTPS 根地址。下面用 `https://worker.example.invalid` 代表它，请换成自己的真实地址，不加路径、查询参数或 Token。此时还没有配齐新入口需要的三个 Secret，先继续配对。

## 3. 配对第一台 Mac

```sh
node agent/setup.mjs pair desk https://worker.example.invalid
```

这台电脑的名字是 `desk`，可以换成自己容易记住的英文名。配对会生成权限为 `0600` 的 `~/.ai-workbench/mini-mcp.multi.json`，并在终端输出一行包含 `deviceId` 和 `keyHash` 的 JSON 摘要。保留这行摘要给下一步使用。重复运行相同命令可以找回摘要。

**不要复制整份配置给别人，也不要把其中的 `agentKey` 粘到网页或发到聊天里。** 每台电脑都要单独运行配对命令。

## 4. 设置授权口令和设备表

在管理电脑执行下面的命令，粘贴上一步的一行摘要，按回车，再按 Control+D。多台电脑就每台贴一行。

```sh
node agent/setup.mjs registry
```

输出是一个以 `[` 开头、`]` 结尾的 JSON 数组。保存整个数组，后续增删设备时还会用到。接下来逐条执行以下命令。

**授权口令 `OAUTH_PIN`** 由你在密码管理器里生成并保存。在终端提示输入时粘贴。以后 Gemini 弹出授权页时用同一口令。

```sh
(cd worker && npx wrangler secret put OAUTH_PIN)
```

**签名密钥 `OAUTH_SIGNING_KEY`** 只在首次安装时生成，下面的命令会直接写入 Cloudflare。再次运行会让已有授权失效。

```sh
(cd worker && openssl rand -hex 32 | npx wrangler secret put OAUTH_SIGNING_KEY)
```

**设备表 `DEVICE_REGISTRY`** 在输入提示出现后粘贴刚才保存的完整 JSON 数组。

```sh
(cd worker && npx wrangler secret put DEVICE_REGISTRY)
```

每次更新 Secret 都会发布 Worker 新版本。只配好部分字段时可能暂时返回 503。全部设置完成后执行以下检查。详见 [Cloudflare Secrets 文档](https://developers.cloudflare.com/workers/configuration/secrets/)。

```sh
worker_url='https://worker.example.invalid'
curl -fsS "$worker_url/health"
curl -fsSI "$worker_url/mcp"
curl -fsS "$worker_url/.well-known/oauth-authorization-server"
```

期望看到版本 `2.4.0`、MCP 入口返回 200，以及 OAuth 发现文档。这里验证的是云端。下一步才把 Mac 连上。

## 5. 建立只读测试项目

下面的命令会新建一个独立的 Git 仓库、一个加法函数和一条测试。不需要安装 npm 包，也不需要提交。

```sh
(
set -e
demo="$(mktemp -d "$HOME/mini-mcp-demo.XXXXXX")"
git init -b main "$demo"
printf '%s\n' 'export const add = (a, b) => a + b' > "$demo/add.mjs"
cat > "$demo/add.test.mjs" <<'JS'
import test from 'node:test'
import assert from 'node:assert/strict'
import { add } from './add.mjs'

test('adds two positive numbers', () => {
  assert.equal(add(2, 3), 5)
})
JS
(cd "$demo" && node --test)
printf '项目绝对路径 %s\n' "$demo"
)
```

应该有 1 条测试通过。复制最后打印的绝对路径，替换下一行的示例路径。首次安装使用 `demo`，已有同名项目时换一个新别名，以免替换原登记。

```sh
node agent/setup.mjs project set demo read "/absolute/path/to/mini-mcp-demo"
node agent/setup.mjs project list
```

确认列表中有 `demo`、`read`、`git` 和正确的目录。也可以直接登记普通文件夹，详见[目录与权限管理](operations.md#在本机管理项目权限)。

## 6. 启动 Agent 并关联 Gemini

```sh
NODE_USE_ENV_PROXY=1 node agent/agent.mjs --config "$HOME/.ai-workbench/mini-mcp.multi.json"
```

看到「mini-mcp Agent 已连接」后，保持这个终端运行。需要代理时先在同一终端设置 `HTTPS_PROXY` 为你正在使用的本机代理地址。若使用 fnm，可先运行 `fnm use 24.22.2`。

打开 [Gemini 网页版](https://gemini.google.com/)，依次进入设置、关联应用、添加自定义应用。填入自己的 Worker 地址，末尾加 `/mcp`。

```text
https://worker.example.invalid/mcp
```

在跳转出的授权页输入第 4 步设置的口令。回到对话，用 `@` 选中这个应用，发下面这句话。

> 先用 repo_list 查设备，再看 desk 的项目列表。读取 demo 的 add.mjs 和 Git 状态，不要派单。

看到 `desk` 在线、`demo` 可读、`allowCoder` 为 `false`，且能解释 `add` 的行为，说明基本链路已通。新仓库没有提交时 `HEAD` 为空是正常的。

## 7. 第一次派单

先检查配置里的 `engines.codex.command`。默认指向 ChatGPT.app 内置的 Codex CLI，找不到时可填已安装的 `codex` 可执行文件绝对路径。先在本机确认这个 CLI 已登录并可运行。

在另一个终端进入工具目录，运行下面的命令。2.4 多设备 Agent 空闲后会自动加载项目设置。

```sh
node agent/setup.mjs project access demo write
```

请 Gemini 重新查看项目列表，确认 `access` 为 `write`。现在可以试一次写入。

> 在 desk 的 demo 用 implement 模式，只改 add.test.mjs，增加 add(-3, 3) 等于 0 的测试，执行 node --test。不要提交或推送。回复请求号和任务号后结束本轮。

等本机完成提示后说「查」。期望看到 2 条测试通过，差异只包含新增测试。也可以在另一个终端进入刚才打印的测试目录，运行 `node --test` 和 `git status --short` 核对。初始文件未跟踪时，单独运行 `git diff` 可能没有内容。

## 升级与回退

切换前，等所有任务结束，保存当前版本、Worker 配置和本机配置，确认能恢复原有凭据。不要在共享聊天里粘贴备份。

| 当前版本 | 升级方式 |
| --- | --- |
| 单机版，地址有 `/u/设备名/mcp` | 先用第 3 步配一份空白白名单，或执行 `node agent/setup.mjs pair desk --from-current` 复制原配置里的**所有项目权限**。检查白名单，沿用原 `worker/wrangler.toml` 部署新版代码，再做第 4 步。已有 PIN 可保留。停掉旧 Agent，使用新配置启动，在 Gemini 改用 `/mcp` 重新关联。 |
| 2.0 多设备版 | 保留设备表、签名密钥和本机配置。将 Worker 和每台 Agent 一起升级至 2.4，重新启动 Agent，刷新 Gemini 工具列表。确认 `coder_start` 有 `mode` 和 `request_id`。2.0 的 Agent 不会接收新版任务。 |
| 2.3 多设备版 | 等任务结束后升级并重启 Agent，部署 2.4 Worker，刷新工具列表。原权限和固定超时保留。需要新能力时参照[日常管理](operations.md)启用。 |
| 2.2 多设备版 | 保留原配置，等任务结束后更新各台 Agent，再部署同版本 Worker。刷新 Gemini 工具列表，确认 git_inspect 有 view 参数。旧 Agent 无法提供新查询。 |
| 2.1 多设备版 | 保留配对和设备表。先检查现有 `allowCoder: true` 路径，普通目录升级后也可派单。只允许 Git 根目录的项目请显式加 `workspace: false`。换用新版 Agent 并重启，已有只读配置继续只读。Worker 协议兼容，更新 Worker 后 Gemini 可获得新版权限说明。 |

多设备版不使用旧版的静态 Bearer 和带密钥的 Agent URL，也不会启用旧配置里的 `commitBranch` 提交权限。升级时不自动导入单机版历史。要退回旧版，先停新版 Agent，恢复对应的 Worker 版本、绑定和凭据，再使用旧配置与原地址。仅删除一部分多设备 Secret 会导致 503。

## 从源码安装与运行测试

如果选择 Git 克隆，下面的命令会把工具和共享规则放到两个并排的目录。已有项目时只克隆缺少的部分。

```sh
git clone https://github.com/starql/gemini-codex-mcp.git mini-mcp
git clone https://github.com/starql/codex-ai-studio-handoff.git ais-handoff
cd mini-mcp
```

执行第 1 步安装规则，就能继续部署。只想跑自动化测试时，可直接在 `mini-mcp` 目录使用旁边的规则，无需登录 Cloudflare 或启动 Agent。

```sh
(
  set -e
  for file in agent/*.mjs worker/*.mjs test/*.mjs; do
    node --check "$file"
  done
  AI_WORKBENCH_DIR="$PWD/../ais-handoff" node --test test/*.test.mjs
)
```

测试使用临时 Git 仓库、模拟编码引擎和本机测试服务。实际网页授权、Codex 账号可用性、Mac 通知和跨物理机协作请按前面的步骤单独验收。
