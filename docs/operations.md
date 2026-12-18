# 日常管理与排障

[返回首页](../README.md) · [安装与升级](setup.md)

下文使用 2.4 多设备模式。命令默认在 `mini-mcp` 目录执行。配置和运行记录默认放在 `~/.ai-workbench`，自定义目录时，配对、启动和交接命令都要使用同一个 `AI_WORKBENCH_DIR`。

## 管理项目、设备和账号

### 在本机管理项目权限

先完成设备配对。在这台 Mac 的 `mini-mcp` 目录运行。下例假设 `~/Projects` 已存在，别名叫 `work`。

```sh
node agent/setup.mjs project set work read "$HOME/Projects"
node agent/setup.mjs project list
```

列表每行依次显示别名、权限、目录类型和本机路径。看到 `missing` 时，先检查路径和 Mac 文件访问权限。列表可能包含私人路径，只在本机查看。

| 权限 | Gemini 能做什么 | 本机配置 |
| --- | --- | --- |
| `read` | 列目录、读文件、搜索、查看已有 Git 状态，不能派单 | `allowCoder: false` |
| `review` | 还可让 Codex 做只读调研、挑刺、独立评审 | `allowCoder: false` 和 `allowReview: true` |
| `write` | 还可让 Codex 在工作区改文件和跑测试 | `allowCoder: true` |
| `maintain` | 具体 Git 仓库还可按指定文件做本地提交 | `allowCoder: true` 和 `maintainer: true` |

只想改权限，用 `access`。只想取消登记，用 `remove`。下面三行按需选一行执行。

```sh
node agent/setup.mjs project access work review
node agent/setup.mjs project access work write
node agent/setup.mjs project remove work
```

- `set` 新增或替换一个别名的路径、权限和目录模式，`access` 保留路径和模式，`remove` 不删除目录和文件。设备名和项目别名用 1–64 位英文字母、数字、连字符或下划线，首位为字母或数字。
- 命令只改本机 `~/.ai-workbench/mini-mcp.multi.json`，原子写入并保持 `0600`。也可以手改其中的 `projects`，路径要写绝对路径。使用自定义工作目录时，注意 `AI_WORKBENCH_DIR` 要与 Agent 一致。
- **多设备 Agent 空闲后的下一次项目请求自动加载项目、模型默认值和超时设置。** 忙时可继续查单和停单，改设备、配对、引擎、规则或程序本身仍要重启。 改权限无需部署 Worker。请 Gemini 重新调用 `repo_list` 查看设备的项目列表，用 `access` 核对权限。旧版只看 `allowCoder` 会把评审权限也显示成不可写。
- 同一个 Worker 的所有已授权账号共享项目权限。Gemini 对话不能修改项目登记。只给允许发送给 Gemini 和本机编码引擎处理的目录授权。

### 需要跨子目录开发时

普通文件夹、单个 Git 仓库、包含多个仓库的父目录都能登记。比如要同时改前端和后端，可以只给共同父目录 `work` 开放写入，再给两个子仓库各加一个别名，用于单独检查差异。

```sh
node agent/setup.mjs project set work write "$HOME/Projects"
node agent/setup.mjs project set web read "$HOME/Projects/web" git
node agent/setup.mjs project set api read "$HOME/Projects/api" git
```

**父目录的写权限覆盖子目录，包括未单独登记和以后新增的目录。** 上例中的 `web` 和 `api` 只限制通过各自别名发起的操作。通过 `work` 派单仍能改两者。要保护某个子目录，就撤掉覆盖它的父目录写权限，逐个登记需要修改的项目。降低权限或移除别名后，也要检查同一路径是否还有其他授权。

最后一个参数可省略。默认 `auto` 根据根目录是否有 `.git` 文件或文件夹选择模式。指定 `git`（配置中 `workspace: false`）要求 Git 根目录，指定 `workspace`（`workspace: true`）按普通目录处理。Git 元数据损坏时请先修复，不会因 Git 执行报错而自动跳过检查。

普通目录无需 `git init`，用 Codex 沙箱执行，不能把用户主目录或包含 Agent 配置的目录作为普通开发工作区。父子项目不能同时派单。普通目录没有统一的 Git 差异和漂移检测，`workspace_drift: null` 表示无法判断。让 Gemini 分别对 `web` 和 `api` 调用 `git_inspect`，非 Git 文件用 `file_read` 和测试结果核实。单仓开发直接使用仓库别名，可保留任务前后的 Git 证据。

### 给同一个入口加第二台 Mac

1. 在新电脑准备同版本代码、共享规则和测试目录。执行 `node agent/setup.mjs pair laptop https://worker.example.invalid`，地址换成已有 Worker 的根地址。每台电脑必须使用自己的设备名和密钥。
2. 在管理电脑运行 `node agent/setup.mjs registry`，粘贴**所有要保留的设备**的配对摘要，每行一台，回车后按 Control+D。最多 16 台。找不到原摘要时，在原电脑重新执行原配对命令。
3. 在工具目录执行 `(cd worker && npx wrangler secret put DEVICE_REGISTRY)`，粘贴完整数组。这个操作会替换整张设备表。不要重新生成签名密钥。
4. 在新电脑配置白名单并启动 Agent。让 Gemini 用空参数 `repo_list` 查看设备。新增设备未出现时，刷新关联应用的工具列表。

撤下设备也用同一个流程，把它从数组中去掉即可。已经启动的任务可能仍在原机运行，需要单独处理。两台电脑使用相同项目名时，每次明确说出目标电脑。

### 用多个 Gemini 账号

每个符合条件的账号在 Gemini 网页分别添加同一个 `/mcp` 地址，并使用同一授权口令。入口没有按人区分权限，所有获准的账号共享项目和任务。它们看不到彼此的 Gemini 聊天记录，但可以查到同一台 Mac 的任务摘要。建议只给互相信任的账号使用。

更换账号或开启新对话后，可以直接发下面这段话。

> 查看 desk 的 demo，先读 active_jobs、recent_jobs 和 Git 状态。告诉我上一单做了什么、现在还有什么没验。先别派单。

最近任务摘要最多 3 条。仓库根目录有可安全读取的 `PROJECT_MAP.md` 或 `项目活地图.md` 时，`map_file` 会提示入口。需要续跑时，只能复用同设备、同项目、同引擎的实施会话。没有 `resume_id` 就按现有证据开新任务。

## 派单参数和额度

Gemini 通常会代填参数。下面是一条 `coder_start` 的示例请求，实际使用时每个新任务都要生成新的请求号。

```json
{
  "device": "desk",
  "project": "demo",
  "mode": "implement",
  "request_id": "d98a2953-b55d-453b-8df3-01a672203bb4",
  "task": "补一条正负数相加为零的测试",
  "contract": "只改 add.test.mjs。运行 node --test，核实两条测试都通过。不提交、不推送。"
}
```

前五项必填。`contract` 最长 3,000 字符，建议写明范围、禁止项、验证命令和通过条件。它是交给 Codex 的任务说明，文件范围仍需通过实际差异复核。

- `request_id` 是派单前生成的请求号，格式为 8–80 位字母、数字、连字符或下划线，首位为字母或数字。原单原参数重试必须沿用原号。内容改变或返工时使用新号。
- `job_id` 是 Agent 登记后的任务号。查单传原设备和两个编号中的一个。停止任务只能用原设备和任务号。
- `resume_id` 用于续跑实施会话。调研、挑刺和独立评审都从新会话开始，不能传这个值。
- 可在单次请求中指定 `model`、`reasoning_effort` 和 `service_tier`。默认由 CLI 选择模型，推理请求 `high`，多设备速度请求 `standard`。速度也可选 `ultrafast` 或 `fast`。实际支持情况和消耗取决于模型及账号。`codex_options` 记录请求值，查到实际模型时才会另有 `model` 字段。

旧版数字 `timeoutMs` 仍表示固定毫秒数。设为 `"auto"` 或省略时，按任务规模计算。配置里的 `limits` 默认将实施摘要限制为 1,500 字符，其余三种摘要各 2,500 字符，差异正文合计 4,000 字符。摘要可设 200–4,000，差异可设 200–12,000。参见[配置样例](../config/mini-mcp.example.json)。

成功时默认不回传原始日志，失败和超时默认返回 stdout、stderr 各最多 15 行脱敏日志。显式指定 `tail_lines` 可取 0–200 行。只想看摘要时设 `include_diff: false`。收到 `context_hint` 可以收尾后开新对话。该提醒按项目统计去重后的工具回传量，无法计量 Gemini 实际 token 或订阅余额。

## 派单前检查与本地提交

指定项目的 `repo_list` 返回 `capabilities`。可用 `requires=git,node` 检查 Agent 的 PATH，派单时再传一遍可拦截缺工具的任务。它不会执行验证命令或证明版本、账号、依赖、测试设备可用。开始执行前还会检查权限、占用、续跑绑定、可执行文件、网络和 Git 基线。提示词中明显冲突的提交指令会提前退回，复杂自然语言仍需人工复核。

**本地提交**。只给信任的具体 Git 仓库授予 `maintain`，普通父目录只用于开发。临时允许一次时，完成后用 `project access demo write` 撤销。已授权客户端可以发起提交，Agent 不会在 Mac 再弹确认框。用户意图由客户端确认，Agent 核验本机设置和结构化参数。

先用 `git_inspect` 查看当前分支、快照和改动，读完待提交文件并按仓库规则完成验证。然后单独用 `coder_start` 传入设备、项目、新请求号和以下字段：

- `mode=local_commit`，`task` 仅为一行提交说明。不要同时指定模型、联网、续跑或开发契约。
- `commit_branch` 和 `snapshot` 取自刚才的检查，`commit_files` 每行一个精确的仓库相对路径，最多 64 个。拒绝敏感路径、过期快照、部分暂存冲突、未完成的合并和检测到的可执行提交钩子。需要钩子的项目请在本机按项目流程操作。
- 只提交所选文件，其他已暂存文件保留。新文件通过意向添加登记，失败时可能留下索引标记，先核对 HEAD 和索引，勿盲重试。任务完成后查 `commit_id` 并用 `git_inspect` 核对提交内容。旧任务不会被自动续跑。

**联网**。网络上限由本机设定，实施派单明确传同名 `network` 才开启。系统默认离线。以下命令按需选一条。

```sh
node agent/setup.mjs project network demo offline
node agent/setup.mjs project network demo development registry.npmjs.org
node agent/setup.mjs project network demo test test.example.invalid
node agent/setup.mjs project network demo custom api.example.invalid
node agent/setup.mjs project network demo online
```

中间三种策略由使用者填写精确域名，多个域名用逗号分隔。要求本机 Codex 支持网络代理，预检需要看到代理标记并确认回环直连受阻。预检失败不降级放行。此功能只用于 Codex 沙箱命令，不控制模型服务或其他宿主进程。`online` 允许一般网络访问，可连接内网和外网，仅给可信项目使用。服务没有推送、部署接口，任务指令禁止这些行为。联网的通用命令仍可能产生外部副作用，不能当作网络防火墙。不要把发布凭据提供给执行环境。

**时长与模型**。自动模式下 `size` 可选 analysis、small、normal、complex、integration，初始时长分别为 10、15、30、60、120 分钟。实施默认 normal，其余默认 analysis。临近超时时最近两分钟仍有输出，每次最多延长 5 分钟，最长为初始时长两倍且不超过 `maxTimeoutMs`（默认两小时）。输出不等于有效进展。配置顶层 `defaults` 支持 model、reasoning_effort、service_tier。指定模型时参考本机 Codex 模型缓存，已知不兼容的档位会在 `codex_options.adjustment` 说明调整，缓存缺失或过时仍可能请求失败。

## 查单和验收

| 返回状态 | 下一步 |
| --- | --- |
| `running` | 等 Mac 的完成提示，不要重复派单 |
| `done` | 对照约定，核对实际执行的检查、通过数和差异 |
| `needs_decision` | 看冲突和证据，决定下一步后再发新单 |
| `failed`、`timeout`、`stopped` | 先看退出码、脱敏日志和已留下的改动，再决定是否返工 |
| `unknown` | 在原机核对进程和工作树，同仓暂时不能继续派单 |

`checks` 最多保留 10 条实际捕获的命令事件与退出码。退出码为 0 也可能一条用例都没执行。对照 `last_message` 和 `unverified` 核对缺口。需要决策时，Codex 可以在最终回复第一行写 `NEEDS_DECISION`。

`coder_check` 保存的是本次任务开始到结束之间可提取的变化，包含符合规则的未跟踪文本。原来已有改动的路径列在 `baseline_files`。同一时间手工编辑的内容也可能算进去。`git_inspect` 读取当前 Git 状态，要看新文件正文可用 `file_read`。独立评审本身通常没有差异，审核时需要对照原实施单。

- `workspace_drift: true` 表示工作区后来变了。只能把该单当历史记录。
- `false` 表示已检查范围的指纹相同。`null` 表示无法核对。
- 出现 `evidence_incomplete`、`diff_error`、截断或排除文件时，补查缺失部分。敏感文件、二进制、软链及超过 200 KiB 的单文件可能被排除。脱敏规则无法保证识别全部敏感数据。

任务记录在本机 `run/mini-mcp-jobs-*.json`，按 Worker 和设备区分，权限为 `0600`，最多 50 条。另在 `run/mini-mcp-requests/` 长期保留按请求号等信息计算哈希的空文件，避免详情淘汰后重复执行。清空记录、换工作目录或换机后不能依赖原来的去重保证。

## 登录后自动启动

先用前台方式确认连接成功。等任务结束后停掉前台 Agent，确认没有同名服务在运行。在工具目录执行以下命令。登录项会记录当前 Node 路径、PATH 和无凭据的本机 HTTPS 代理设置。

```sh
mkdir -p "$HOME/Library/LaunchAgents"
plist="$HOME/Library/LaunchAgents/local.mini-mcp.agent.plist"
test ! -e "$plist" &&
  node agent/setup.mjs login-plist > "$plist.tmp" &&
  plutil -lint "$plist.tmp" &&
  mv "$plist.tmp" "$plist" &&
  launchctl bootstrap "gui/$(id -u)" "$plist"
tail -n 5 "$HOME/.ai-workbench/run/mini-mcp-multi.log"
```

若登录项已存在，上面的命令会保留它。检查状态用 `launchctl print "gui/$(id -u)/local.mini-mcp.agent"`。确认无运行中任务后，用 `launchctl kickstart -k "gui/$(id -u)/local.mini-mcp.agent"` 重启。

停用时运行 `launchctl bootout "gui/$(id -u)/local.mini-mcp.agent"`，再将对应的 plist 移出 `~/Library/LaunchAgents`。换了 Node、工具目录或代理后，请停用并重新生成登录项。

## 手动交给 Antigravity App

只有在决定换到 App 继续开发时才用。先确认原设备的 `implement` 任务已经结束，仓库没有其他写入。下面两步分开执行。

1. 在原机运行 `node agent/handoff.mjs begin <job_id>`，把占位符换成原任务号。它会占用该仓库，生成权限为 `0600` 的脱敏 Markdown 文件并打印路径。先核对内容，再手动在 App 打开正确的仓库和交接文件。
2. 确认 App 已彻底停止写入后，用同一任务号运行 `node agent/handoff.mjs end <job_id>`。再请 Gemini 另派只读 `review` 核对当前工作区。

交接命令不会自动启动其他应用。占用期间，共享同一工作目录的 Agent 会拒绝同仓或父子目录派单，其他编辑器和其他电脑仍可以写文件。交接和恢复命令默认读取多设备配置，可追加 `--config 文件路径`。

## 故障排查

| 现象 | 先检查 |
| --- | --- |
| 没有自定义应用入口 | 对照 [Gemini 要求](https://support.google.com/gemini/answer/17209137?hl=en) 检查个人账号、地区、语言和历史记录设置，在网页版关联 |
| `/health` 正常但无法关联 | 确认新部署的版本为 2.4.0，检查 `/mcp` 及 OAuth 发现文档。旧单机地址迁移后会返回 404。未授权的 MCP POST 返回 401 属于正常行为 |
| 503 | 核对设备表、签名密钥、授权口令和 Worker 的 `DEVICE_HUB` 绑定。部分新配置缺失时服务会拒绝请求 |
| 设备离线或关闭码 1006 | 确认 Mac 醒着、Agent 正在运行、代理可用、设备名和配对摘要匹配 |
| 关闭码 4000 | 同一设备身份被新连接替换，旧 Agent 停止抢连。不要把一台电脑的配置复制到另一台 |
| 看得到项目但无法派单 | 先看 `repo_list` 的 `access`。写入需要 `write` 和 `implement`，普通目录需选择 Codex。再检查路径、CLI 登录状态和 Agent 是否已重启 |
| 没有通知 | 检查 macOS 通知权限。后台响铃字符可能只写进日志。回原对话要求查一次即可 |
| 派单没拿到任务号 | 用原设备和 `request_id` 查一次。查不到再看 `active_jobs` 和 `recent_jobs`。不要换号重发 |

### 忘记授权口令

先检查自己的密码管理器。Cloudflare 控制台和 Wrangler 不能显示已设置的 Secret 明文。确认 Worker 名称后执行下面这条命令，在交互提示中输入新口令并安全保存。

```sh
(cd worker && npx wrangler secret put OAUTH_PIN)
```

所有账号下次授权时都要用新口令。15 分钟内连续输错 5 次会临时锁定 15 分钟。更改 PIN 不会撤销已签发的访问令牌。需要让全部已有授权失效时，才更换签名密钥，并让所有账号重新关联。

### 任务状态未知

先核对原机的进程、当前 Git 状态和执行记录。确认其他任务已结束，停止本机 Agent，确认原任务及子进程、外部 App 均已停止写入。只有此时才运行 `node agent/handoff.mjs reconcile <job_id> --confirm-stopped`，再重新启动 Agent。命令只核对遗留的 `running` 或 `unknown` 任务，不会杀进程或判定验收通过。若提示锁归属不符，保留现场核查，不要直接删除锁文件。

## 只读审查

在 Gemini 中选定设备和具体 Git 仓库别名，再用 `git_inspect`。普通父目录没有统一历史。查询只访问本机已有 Git 数据，不执行 fetch、不切换分支、不消耗 Codex 派单额度。

| 想了解什么 | 参数示例 |
| --- | --- |
| 当前状态、已暂存和未暂存差异 | 不传 view 和 commit |
| 某次提交的补丁 | `commit=abcdef0`，合并提交只比较第一父提交 |
| 两个版本之间的净变化 | `view=compare base=v1 ref=v2` |
| 功能分支从共同祖先开始的改动 | `view=merge_base base=main ref=feature` |
| 某个版本的文件全文 | `view=file ref=v1 path=src/app.js` |
| 每行最后改动的提交 | `view=blame ref=main path=src/app.js` |
| 跟随改名查最近最多 20 条提交 | `view=history path=src/app.js` |
| 分支及本机远程跟踪分支、标签、工作树、stash 列表 | `view=branches`、`tags`、`worktrees`、`stash` 四选一 |

`ref` 默认 HEAD，可填哈希、分支或标签。分支和标签同名时写完整名称，如 `refs/heads/main`。不要传 shell 命令或组合表达式。比较结果读 `commit_diff`，列表和文件读 `text`。长结果用 `next_offset` 作为下次 `offset`，其余参数保持一致，直到 null。审查移动中的分支时用返回的提交哈希固定版本。工作树列表隐去本机路径。过滤数 `excluded_count` 非零时应说明缺口。疑似密钥可能导致整个查询被拒绝。

服务向客户端声明五个只读工具。Gemini 决定是否提示授权，提示本身不代表本机拒绝访问。派单和停止任务仍需单独判断。

### 短任务回传试用

本机 Agent 配置顶层加 `"waitSeconds": 12`，空闲时重启 Agent，配套更新 Worker 的对话指引。设为 0 或删除后重启可关闭，允许 0–20 秒。这个值只控制启动后的等待，任务本身仍遵守原超时。网页能等待多久需要实测。

- 普通任务只等一次。及时结束就直接带回结果和验证缺口，省略原始日志和完整补丁。复杂任务、联调任务及重复请求直接返回。仍在运行时保留原任务号，不轮询、不重派。
- 系统通知只补充耗时和有记录的检查命令成功数。检查命令成功不代表所有测试通过。
- 下次成功读取同项目目录、Git、文件或搜索时，最近三条中的新结果随响应带回一次。目录和 Git 使用 recent_jobs 的 new_result 标记，文件和搜索使用 job_updates。不会唤醒已结束的网页对话。
- 标记按本机 Agent 共享，生成响应即消费，没有网页送达回执。重启、重新加载配置、其他账号先读或断线都可能漏提醒。可用同项目 recent_jobs 或原任务号核对，切勿重新派单。
