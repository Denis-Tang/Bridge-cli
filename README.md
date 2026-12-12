# Bridge · 可中断、可恢复的本地编程任务

Bridge 在本地把复杂的编程需求拆成可并行、可恢复的任务。Codex 负责规划和审查，Pi 在隔离的 Git worktree 中修改代码，SQLite 记录执行进度。任务中断后，可以复核已有提交，从暂停点继续。

## 一条命令体验恢复

准备好 Node.js 24.x 和 Git。安装了命令行工具后，在任意目录运行下面的命令。演示使用模拟模型，不需要 Pi、Codex、登录或 API 密钥。

```sh
bridge demo
```

从源码试用时，在 Bridge 仓库中运行 `npm ci --replace-registry-host=registry.npmmirror.com`，再运行 `npm run demo`。如果拿到的是本地安装包，可在空目录用 `npm exec --package=./bridge-orchestrator-0.1.0.tgz -- bridge demo`。首次安装依赖需要 npm 注册表或本地缓存。

演示在临时 Git 仓库里完成一个小需求，把以分为单位的订单金额导出成 CSV。程序会真实创建提交并测试 1,250 分和 5 分两种输入，随后模拟一次审查服务中断。

| 观察点 | 演示如何验证 |
|---|---|
| 中断时主分支是否干净 | 在施工进程退出后读取 SQLite，检查 `main` 尚未出现导出文件 |
| 重启后有没有重复施工 | 通过 CLI 的 `resume` 在新进程重试审查，确认前后只有同一条执行记录，审查的提交哈希未变 |
| 合并结果是否正确 | 验证原提交已合入 `main`、覆盖完整、路径锁已释放，在目标分支再次运行测试，输出 `BR-42,12.50` |

默认演示结束会清理临时项目。要亲手操作，可运行 `bridge demo --pause`，源码用户运行 `npm run demo -- --pause`。该模式会保留临时仓库，并打印本次运行的查看及恢复命令。只对演示生成的暂停和重试决策使用这些命令。验证完成后可删除输出中标注的临时目录。

`bridge demo --json` 输出中断前的 `paused.commit` 和恢复后的 `result.reviewedCommit` 等证据。模拟审查不能用于评估真实模型的审查质量。原有问候文件演示可在源码目录运行 `npm run demo:hello`。

## 常用命令

构建后，在 Bridge 仓库中用 `npm run --silent bridge -- --help` 查看帮助。安装了本地包的环境可使用 `bridge` 或原来的 `brainctl`，两者调用同一份程序。下表假设当前目录是目标项目。

| 目标 | 命令 | 行为 |
|---|---|---|
| 检查项目配置 | `bridge init` | 只预览，`--apply` 才写入 |
| 预览请求 | `bridge plan "任务" --dry-run` | 不调用模型，也不创建运行 |
| 生成真实计划 | `bridge plan "任务" --worker real-pi --reviewer codex-cli` | 调用 Codex 规划，保存执行配置，等待审批 |
| 核对计划 | `bridge status <run-id>` | 只读查看任务、审批、配额和暂停原因，可加 `--json` |
| 批准执行 | `bridge run <run-id> --allow-real-project` | 真实项目需明确授权。按需附加 `--approve <decision-id>` 逐项确认 |
| 恢复暂停 | `bridge resume <run-id> --confirm-pause <pause-id> --allow-real-project` | 核对当前暂停。产品决策还需匹配的 `--approve` 和非空 `--decision-note` |

`plan` 和 `run` 兼容原来的 `submit` 和 `approve`。省略运行 ID 时，`status` 列出最近十条记录，`run` 和 `resume` 只会选择目标项目唯一未结束的运行。没有匹配或存在多条记录时会停止。恢复没有暂停记录的中断运行必须显式指定运行 ID。

`run` 与 `resume` 返回 `0` 表示执行完成，`2` 表示调度返回但尚未完成，或已处理单项审批、仍需确认其他决策。输入、权限、预检或执行出错时返回 `1`。请用 `status <run-id>` 确认具体状态。

## 复现对照实验

| 命令 | 可验证的内容 |
|---|---|
| `npm run bench` | 真实 Git 和 SQLite，模拟模型。每组跑 3 轮相同的 8 个任务，比较串行、并行、并行加聚合审查，逐轮验证目标分支 |
| `npm run ab:compare -- --demo` | 用固定合成数据演示报告校验，输出 `SYNTHETIC` |
| `npm run --silent ab:compare -- --report ./ab-results.json --json` | 离线校验已有报告，输出中位数、范围、失败轮和取消轮 |

以上命令均不调用外部模型。模拟耗时和调用数不能换算为实际 Token 或费用。真实对照需要单独授权、配额和原始证据，见[实验手册](docs/REAL-PROVIDER-AB-RUNBOOK.md)。

## 当前状态

- 当前包版本为 `0.1.0`。本工作区改动尚未发布到 npm。
- 模拟回归和真实运行的验证范围见 [运行记录](docs/REAL-RUN-READINESS.md)。
- **真实 Provider 端到端**：⏸ 待授权运行（尚未完成同任务真实 Pi/Codex 端到端验证）
- **Token 节省声明**：⚠️ 未完成 sequential A/B，不宣称固定节省百分比

## 工作方式

```mermaid
flowchart LR
    A["Codex 生成分阶段 DAG"] --> B["用户批准计划"]
    B --> C["Pi 只读理解门 >= 95%"]
    C --> D["同阶段可运行任务进入滚动并发池"]
    D --> E["任务范围检查 + 任务质量门"]
    E --> F["高风险/返工任务逐项 Codex 审查"]
    E --> G["低中风险任务聚合为阶段审查"]
    F --> H["阶段集成质量门"]
    G --> H
    H --> I["合并目标分支，进入下一阶段"]
```

- 阶段是严格屏障：阶段一全部通过、集成和合并后，阶段二才开始。
- 同阶段不是“一次开完所有 Pi 窗口再整批等待”：Scheduler 维持并发上限，任一任务结束就立刻补充新的依赖就绪任务。
- 返工仍使用新的 Pi 进程、新分支和新 worktree，但从上一有效 attempt 分支继续，只发送失败摘要、审查发现和累计 diff。
- 正式 Pi Provider 在施工前强制经过只读理解门；两轮技术答疑后仍低于 95%，或涉及需求、隐私、费用和范围选择时暂停给用户。

## 准备与验证

要求 Node.js 24.x（支持区间 `>=24.0.0 <25.0.0`）和 Git；真实施工另需已配置的 Pi CLI 和 Codex CLI。Bridge 不支持 Node 22，也不会在 doctor 中放宽该区间。

```powershell
npm ci --replace-registry-host=registry.npmmirror.com
npm run check
npm run brainctl -- doctor
```

测试和 CI 只使用 fake Provider 或 disposable Git 夹具，不应消耗真实 Provider Token。

### 运行方式（受限环境固化）

- **统一入口**：构建后用 `node dist/cli/brainctl.js ...` 运行（`npm run build` 的 postbuild 会自动把 15 个 `.sql` 迁移复制进 dist）。不要用 `tsx`/`esbuild` 跑 CLI：受限环境下它们经命名管道捕获子进程输出会触发 EPERM。
- **测试**：vitest 一律加 `--pool=threads`（`npx vitest run --pool=threads`），避免 fork 子进程的命名管道 EPERM。
- **克隆**：受限环境优先用 `git archive` 导出仓库快照，避免 `git clone` 的网络/管道限制。
- **integration worktree 依赖**：stage 质量门在新建的 integration worktree 内运行，而 `git worktree add` 不会带入 `node_modules`。调度器默认在跑门之前把 worktree 的 `node_modules` junction 到 run 本地依赖副本（`.brainctl-dev/int-deps/<runId>/node_modules`，见 `src/core/int-deps.ts`），不会指向主仓库 node_modules，避免 merge 后 worktree 清理连带清空主仓库依赖。
- **构建产物自检**：`brainctl doctor` 会核对 `dist/state/migrations/sqlite/*.sql` 数量与 src 一致（15），缺失会提示重新执行 `npm run build`。

## 接入真实项目

先用 `init` 预览配置。确认后加 `--apply` 写入配置，填写允许修改的 `allowedPaths` 并核对质量门。真实规划会调用 Codex，需要先配置 `costBudget` 和启用 `governance.enabled`。真实 Pi 施工需要配对 `codex-cli` 审查，详见 [项目配置](docs/CONFIG.md)。

以下 PowerShell 示例先从 Bridge 仓库取得已构建的 CLI 路径，再切换到目标项目。这样治理配置和默认 SQLite 状态库都位于目标项目下。逐步执行，确认每一步的结果后再继续。

```powershell
$cli = (Resolve-Path ./dist/cli/brainctl.js).Path
Set-Location "C:\path\to\project"

# 1. 只读预览。确认配置后重新运行并加 --apply，再编辑 .brainctl/project.json
node $cli init

# 2. 确认写入范围、质量门和调用配额已配置，启用治理
node $cli config project .
node $cli config set governance.enabled true

# 3. 调用真实 Codex 生成计划，指定真实施工与审查工具
node $cli plan "实现一个分阶段需求" --worker real-pi --reviewer codex-cli

# 4. 将示例值替换为上一步返回的运行 ID，核对计划和待审批项
$runId = "run_..."
node $cli status $runId

# 5. 处理待审批项并确认允许修改项目后，批准执行
node $cli run $runId --allow-real-project

# 可选，启动本机只读状态台
node $cli dashboard --run-id $runId
```

Dashboard 只允许绑定 `127.0.0.1`、`localhost` 或 `::1`，没有批准、取消、重试或写入 API。命令行仍是完整控制面。

## 执行模式

项目 `.brainctl/project.json` 默认：

```json
{
  "executionMode": "token-efficient"
}
```

- `token-efficient`：低/中风险首轮任务通过任务质量门后跳过逐任务 Codex 审查，在阶段集成时做一次聚合审查；高风险和返工任务仍逐项审查。
- `simple`：小任务的轻量模式，仍保留范围、质量门和必要审查升级。
- `default`：兼容模式，每个任务逐项审查。

可用 `--execution-mode default|simple|token-efficient` 显式覆盖。优先级为 CLI > run 配置快照 > 项目配置 > 安全默认值；`approve` 和 `resume` 会复用创建 run 时的脱敏快照。

## 调用配额与恢复

真实 Provider 运行必须在项目配置中提供 `costBudget`。`costBudget` 的数值是**无单位的最坏单次调用配额**：`limit` 是该 Run 的调用配额上限，`maxPiCallCost` / `maxCodexCallCost` 是每次真实 Pi/Codex 调用前原子预留的最坏单次配额；配置中**没有** `currency` / `pricingVersion`，数值不代表任何货币金额或账单。Bridge 在每次真实调用前用 SQLite `BEGIN IMMEDIATE` 原子预留该配额；缺少预算、账本不可用或余额不足都会在进程启动前暂停。Provider 没有返回可信用量时，整笔预留保留为 `usage_unknown/unavailable`，不会按 0 继续。

这套账本是用户声明配额下的运行硬门，不是货币账本，也不替代 Provider 官方账单。`status` 和 Dashboard 显示已确认、已预留、未知用量和剩余配额；真实计费仍以 Provider 为准。

### 孤儿 worktree / 分支回收（`brainctl gc`）

长时间运行、反复失败的场景会在 `.brainctl-dev/worktrees` 下积累孤儿 worktree 目录和 `brainctl/*` 分支。`gc` 是**默认只读**的盘点命令，让用户先看到积了多少，再显式决定回收：

```powershell
# 只读盘点：三类分类（可安全回收 / 需人工判断 / 不得触碰）+ 汇总
npm run brainctl -- gc --db "C:\path\to\state.db"

# 受约束回收：只处理现场复核通过的"可安全回收"条目
npm run brainctl -- gc --db "C:\path\to\state.db" --apply --decision-note "<原因>"
```

- **默认绝不删除任何东西**；不带 `--apply` 时纯只读。
- `--apply` 必须同时提供 `--decision-note`，否则 fail closed（退出码 1，不删除）。
- 只回收满足全部条件并**删除前现场逐条复核**的条目：在 worktrees 根内、对应 attempt 已终态、无未提交 tracked 改动、分支无未合并 commit。
- **硬护栏**：分支含未被目标分支吸收的 commit（`git merge-base --is-ancestor` 不成立）时一律归"需人工判断"并在报告中显著标注——这类分支可能承载已付费但尚未接纳的工作，删除后将无法用 `recover attempt` 接纳；`--apply` 不会碰它们。
- 回收方式：仍被 git 注册的走 `git worktree remove` 安全路径（脏则 git 自己拒绝）；已注销的残留目录优先送回收站，Windows 长路径失败时走短路径隔离区，最后才永久删除；每次回收写入 SQLite 审计事件（含 `--decision-note`）。
- **不自动回收**：`gc` 是用户显式发起的独立操作，不会挂到 paused/failed 路径自动执行，避免误删排障证据。

如果 Pi 已产生可验证提交，但结果协议、Reviewer 或后续流水线失败，不要重复付费启动 Pi。使用正式恢复命令先把现有成果接纳为 `worker_completed`：

```powershell
npm run brainctl -- recover attempt <attempt-id> `
  --commit <sha> `
  --worktree "C:\existing\clean-worktree" `
  --branch "brainctl/..." `
  --db "C:\path\to\state.db"

npm run brainctl -- status <run-id> --db "C:\path\to\state.db"
npm run brainctl -- resume <run-id> --confirm-pause <active-pause-id> `
  --allow-real-project --db "C:\path\to\state.db"
```

`recover attempt` 只接纳该任务的最新 attempt，并会重跑范围门、`git diff --check` 和任务质量门；这些外部校验通过前，SQLite 只读且不会应用迁移。若变更超出冻结的 TaskSpec 范围、但仍在 Run 保存的项目 `allowedPaths` 内，必须显式添加 `--allow-scope-expansion --decision-note "<原因>"`，原始 TaskSpec 不会被改写。接纳记录会绑定 commit、实际文件摘要、批准的扩展摘要和对应路径锁；后续 `resume` 会重新核对这些证据，只把精确批准的扩展加入本次有效范围。恢复不会把 Run 冒充为已完成，真实 Review、阶段集成和最终覆盖仍不可跳过。

## 质量门

Bridge 的完成条件不是 Worker 自报 PASS，而是证据链全部成立：

1. Pi 返回可解析的 `WorkerResult`，真实执行必须存在触及预计路径的 Git diff。
2. diff 必须通过 allowed/forbidden path 范围校验。
3. 每个任务必须通过项目定义的任务质量门；没有质量门会 fail closed。
4. 高风险、返工或异常任务必须通过逐任务审查；真实 Pi 只能搭配真实 `codex-cli` Reviewer，`local-rule` 仅用于 fake/disposable 路径。
5. 每个阶段的最终 integration commit 都必须通过聚合审查；token-efficient 不能跳过这道最终审查。
6. 合并后的集成 worktree 必须再次通过阶段质量门。
7. 目标分支不得在审查后漂移，最终 merge tree 必须与已审 integration tree 一致，才能记录 `reviewCoverageStatus=complete`。
8. 取消、预算、审批、锁、合并冲突和最终状态收敛检查必须全部允许合并。

质量门命令使用 argv 向量执行；Shell 只允许显式配置。详细配置见 [docs/CONFIG.md](docs/CONFIG.md)。

## Phase 0 freeze 证据快照（2026-08-16）

> 本节为 2026-08-16 Phase 0 freeze 的**当前**证据快照；历史快照数字逐字保留在 [docs/REAL-RUN-READINESS.md](docs/REAL-RUN-READINESS.md) 与 [docs/HISTORY.md](docs/HISTORY.md)。

- **当前 fake/disposable 全回归**：92/92 文件、1082/1082 测试通过；TypeScript build 与 `git diff --check` 通过；heartbeat 精确测试（1 文件 / 4 项）在连续三次最终 main 全回归中通过。
- **bootstrap 证据**：`f4bb660` 记录为「4 文件、80 测试获批」，其与 migration 015 legacy provenance 的关联见 REAL-RUN-READINESS。
- **窄范围真实 Provider 运行（token 归属已确认）**：`run_1786815966018`（Pi commit `0099365`、最终 merge `c979832`）与 `run_1786817596600`（Pi commit `a74fe7b`、最终 merge `ea1ad8e`）均以 recover 接纳起步（初始 WorkerResult MISSING），经完整 stage gates、fresh Codex stage review 与完整 review coverage 合并进 main；两者真实金额均不可得（`unavailable`），不宣称零成本。
- **调用配额口径**：`costBudget` 为无单位最坏单次调用配额（见 [docs/CONFIG.md](docs/CONFIG.md)），不是金额、不是账单。
- **清理（Phase 0 freeze）**：已接纳的两笔真实 Provider run 的 task worktree 已回收；3 个旧 fake run worktree 保留在 manual_review；失败的首个集成分支 `brainctl/int/run_1786815966018/stage-1/a1` 仍保留；未发生强制删除。
- **未宣称**：零成本、任何货币金额、完整无恢复真实链、正式仓库回写、tag/bundle 完成、生产成熟度或固定 Token 节省；sequential A/B 仍未执行。

## 安全与项目边界

- 默认只允许 fake/disposable 验证；真实项目需要明确 `--allow-real-project`。
- 每个 attempt 使用独立 worktree，路径锁使用 SQLite 原子获取。
- `.env`、Token、Cookie、私钥和 Provider 原始输出不得进入仓库、快照或 Dashboard。
- `paused`、`waiting_decision`、`conflict`、部分 `approved` 都不是完成。
- 对外性能声明必须使用同任务 sequential baseline；合成数据必须标记 `synthetic`。

## 开源协作

项目采用 MIT License。CI 在 Windows 和 Ubuntu 上使用 Node.js 24 运行模拟回归和本地演示。提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [SECURITY.md](SECURITY.md)。当前面向用户的产品名称为 Bridge；`brainctl` 仅表示 CLI 可执行文件。

进一步设计与验收材料位于 `docs/`。权威文档和 10 份历史 HANDOFF 的定位见 [docs/HISTORY.md](docs/HISTORY.md)；其中 `TOKEN-EFFICIENT-CONTRACT.md`、`SYSTEM-DESIGN.md` 和 `REAL-PROVIDER-AB-RUNBOOK.md` 是最重要的边界文档。
