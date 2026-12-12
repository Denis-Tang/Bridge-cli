# 真实运行准入状态

## 2026-12-12 安装包和跨进程恢复验证

- Linux、Node.js 24.22.3、Git 2.56.1 下执行 `npm run check`，104 个测试文件全部通过，1,300 项通过、0 项失败。3 项 Windows 专用测试在 Linux 跳过，尚未运行 Windows CI。
- 从独立源码副本离线安装锁定依赖并执行 `npm run check:package`。本地包从 797 个文件缩减到 143 个，包含 15 份 SQL 迁移、两份 Schema 和运行程序。打包后在独立目录验证两个命令入口、只读诊断、全自动和手动恢复。
- 安装包的 `demo --json` 记录了原提交 `8a4ba25255`，恢复后送审的仍是同一提交。全程只有一次施工，最终目标分支提交为 `73a26d1bb6`，订单样例输出为 `BR-42,12.50`。这些提交来自已自动清理的临时项目，每次运行会不同。
- 手动暂停后提交错误暂停 ID、加入未跟踪文件均被拒绝，审批保持待处理。移除测试所建的文件后成功恢复。针对同树不同提交、分支变化、并行任务、调度器二次复核另有回归测试。
- 本次离线验证只涉及模拟施工和模拟审查。真实模型性能和市场试用结果尚无新增证据。

## 2026-12-12 上一轮 Linux 本地验证

- Node.js 24.22.3、Git 2.56.1，执行 `npm run check`，TypeScript 构建通过，复制 15/15 个 SQLite 迁移。101 个测试文件通过，1,282 项通过，0 项失败。3 项 Windows 专用测试在 Linux 跳过，涉及 Corepack、长路径清理和子进程树终止。
- 运行 `npm run demo` 验证临时 Git 项目中合并的内容和任务记录。在单独目录安装本地打包产物，验证 `bridge` 和 `brainctl` 两个入口、数据库迁移和 `status --json`。在无数据库的临时项目分别运行配置预览、规划预览、状态查询和被拒绝的执行，工作树保持干净。
- 回归包括同项目并发启动保护、过期或已撤销的审批、跨运行决策、精确暂停恢复、审查器暂不可用后复用已有成果、SQLite 写入回滚和报告校验。
- `npm run ab:compare -- --demo` 输出 `SYNTHETIC`，只验证统计逻辑。此次未执行 Windows CI 或真实模型调用。真实 Provider 同任务对照仍待单独授权和计量证据。

### 单独运行 `npm run bench` 的结果

固定 8 个任务，使用模拟 Pi 100 ms 和模拟 Codex 30 ms 延迟，每组 3 轮。9 轮均通过 SQLite 终态、审查覆盖和 Git 目标分支内容验证。表中为每组中位数。

| 模式 | 最大并行数 | 耗时 | 模拟 Pi 调用 | 模拟 Codex 审查调用 |
|---|---:|---:|---:|---:|
| default | 1 | 3,320 ms | 8 | 9 |
| default | 4 | 2,386 ms | 8 | 9 |
| token-efficient | 4 | 1,692 ms | 8 | 1 |

该夹具覆盖低风险任务。两组 default 的审查次数相同。聚合模式保留了一次最终审查，省去了本夹具中的八次逐任务审查。计时包含本机 Git 和 SQLite 操作，主机负载会影响结果。单并发组也使用调度器。不能据此推断真实模型的速度、Token 用量、费用或审查质量。

## 2026-08-16 Phase 0 freeze 历史证据（含 08-17 复核）

**FAKE/DISPOSABLE PASS；窄范围真实 Provider run 已按证据记录；SEQUENTIAL A/B EFFECT CLAIM PENDING。**

### 当前 fake/disposable 全回归

- **95/95 文件、1190/1190 测试通过**（正式仓库回写后全量复核：`npx vitest run --pool=threads`）；TypeScript build（`tsc` + postbuild 复制 15/15 `.sql`）与 `git diff --check` 通过。
- **heartbeat 精确测试**：`tests/core/cost-heartbeat.test.ts` 1 文件 / 4 项，连续三次最终 main 全回归通过。
- **套件覆盖（当前）提及**：migration 015 legacy provenance（`015_backfill_legacy_attempt_provenance.sql` 回填机制 + `tests/state/sqlite-legacy-provenance-backfill.test.ts`）、精确 recover/resume（`tests/cli/recover.test.ts` / `tests/cli/resume.test.ts`）、pre-merged convergence（`tests/core/integration-pre-merged-target.test.ts` 等）、review coverage、Git/SQLite 与 cleanup（`tests/core/gc-service.test.ts`）。
- **历史套件数字（快照，勿与当前混写）**：82/1016（2026-08-02 全回归）、92/92 + 1082/1082（07 docs 落地时的 08-16 复核）、95/1181（08 落地后 08-16 复核）、**95/1190（2026-08-17 正式仓库回写后复核，含 4 个 review 语义回归测试）**。

### 窄范围真实 Provider 运行（2026-08-16，token 归属已确认）

两笔窄范围真实运行均以「初始 WorkerResult MISSING → recover 接纳（`recovery_adopted`）」起步，随后经完整 stage gates（TypeScript build + 全量 vitest）、fresh Codex stage review 与完整 review coverage 合并进 main：

| run | Pi commit | 最终 merge | Pi token（confirmed） |
|---|---|---|---|
| `run_1786815966018`（first Pi call） | `0099365` | `c979832` | input=24744 / output=12142 / cache-read=101760 / total=138646 |
| `run_1786817596600`（follow-up） | `a74fe7b` | `ea1ad8e` | input=15134 / output=6103 / cache-read=152192 / total=173429 |

- **真实金额不可得**：两 run 的 provider money cost 均 `unavailable`（`provider_money_usage_unavailable`）；Codex plan / clarification / stage review 用量均 `unavailable`（`provider_cost_unavailable` / `stage_review_money_usage_unavailable`）。**不宣称零成本**，也不标注任何货币金额。
- **bootstrap 证据**：`f4bb660` 记录为「**4 文件、80 测试获批**」（phase0 freeze bootstrap 基线 commit，位于 origin/main，被 `run_1786815966018` 首个集成分支包含）。**migration 015 legacy provenance 关联**：`015_backfill_legacy_attempt_provenance.sql` 为早于迁移 012 的 attempt 从库内既有证据回填不可变 `attempt_provenance`，不可重建的 packet/prompt 摘要以 `legacy:unavailable` 哨兵标记、`recover attempt` 对此类 attempt 提示完整摘要不作校验；该回填机制正是为 phase0 bootstrap 这类既有证据可经 `recover` 恢复而设（覆盖测试 `tests/state/sqlite-legacy-provenance-backfill.test.ts`）。
- **costBudget 无单位配额口径**：见 `CONFIG.md`；不是金额、不是账单。

### 清理（Phase 0 freeze）

- 已接纳的两笔真实 Provider run 的 task worktree 在 merge 后已回收。
- 3 个旧 fake run worktree（`run_1786815369953` 的 a1/a2/a3）保留在 manual_review（来源不明）。
- 失败的首个集成分支 `brainctl/int/run_1786815966018/stage-1/a1` 仍保留（未合并、未删除）。
- 未发生强制删除（gc 仅只读盘点，`--apply` 未执行）。

### 当前未宣称（红线）

- 不宣称：零成本、任何货币金额、完整无恢复真实链、正式仓库回写、tag/bundle 完成、生产成熟度或固定 Token 节省。
- sequential A/B 仍未执行（见下方历史快照的 A/B 门）。

### 历史套件数字快照（逐字保留，非当前总数）

- 82 files/1016 tests（2026-08-02 全回归，见下方历史快照原文）
- 91/92 files and 1077/1078 tests（bootstrap 前）
- after bootstrap f4bb660：91/92 files and 1080/1081 tests
- 当前（08-16）：92/92 files and 1082/1082 tests（见本节上方）

## 历史快照（2026-08-02，逐字保留）

### 当前结论

**FAKE/DISPOSABLE PASS；CURRENT PRIVATE REAL-RUN REGRESSION PENDING；SEQUENTIAL A/B EFFECT CLAIM PENDING。**

当前实现已通过 Node 24.14、真实磁盘 SQLite、disposable Git、fake worker/reviewer 和 synthetic benchmark 的完整回归。本轮没有启动真实 Pi 或 Codex Provider，没有读取 `.env` 或凭据值，Provider 调用为 0、确认费用为 0。

2026-07-28 的真实 DeepSeek Pi + Codex CLI 结果保留为历史证据，但它早于本轮 PauseRecord、成本 reservation、actual-path claim/provenance、只读 Dashboard、澄清工具门和 scheduler 拆分，不能代替当前树的真实 Provider 回归。当前树只有在用户另行明确授权、设置预算并先通过 disposable 副本后，才能重新取得 PRIVATE REAL-RUN PASS。

### 2026-08-02 fake/disposable 全回归

以下命令均在 `C:\path\to\bridge` 执行，runner 全部为 fake/disposable/synthetic；测试文件总数为 82，合计 1016 项通过：

- `npm run build`：退出码 0。
- `npm test -- tests/state`：12 文件／151 项，退出码 0。
- `npm test -- tests/adapters tests/cli tests/e2e tests/git tests/privacy tests/quality tests/recorder tests/schemas tests/utils tests/privacy-mainline.test.ts`：31 文件／363 项，退出码 0。
- `npm test -- tests/core --exclude "tests/core/benchmark*.test.ts"`：31 文件／407 项，退出码 0。
- `npm test -- tests/acceptance`：4 文件／69 项，退出码 0，最终复跑 214.33 秒。
- `npm test -- tests/core/benchmark-concurrency.test.ts`：1 文件／10 项，退出码 0，197.43 秒。
- `npm test -- tests/core/benchmark-correctness.test.ts tests/core/benchmark-long-task.test.ts tests/core/benchmark-token.test.ts`：3 文件／16 项，退出码 0，159.42 秒。
- `git -c core.quotepath=false diff --check`：退出码 0。

首轮 acceptance 的唯一失败是旧测试仍匹配 Stage 6 之前的 `undeclared_same_path_conflict` 文本。生产路径当时已经正确在 worker spawn 前暂停；测试已改为断言不可变 PauseRecord 的 `declared_write_conflict_missing_dependency` 和 `declared_preventable` 事件层，精确复跑与完整 acceptance 均通过。生产状态机和冲突门没有放宽。

当前树不存在 `_archive` 测试目录或 `*.integration.test.ts`，因此 CLI `--exclude` 覆盖 Vitest config 的旧假失败假设不构成本轮门禁。

### disposable 场景证据

- pause → 精确确认 → ready → completed：`tests/cli/resume.test.ts` 的 4 项覆盖缺失、错误、过期和精确 `--confirm-pause <id>`；`tests/core/stage-pause-resume.test.ts` 的 7 项覆盖原子消费 PauseRecord、并发唯一解析和 `paused -> ready -> running -> integration -> completed`。合并执行 11/11 通过。
- stale cost reconcile：`tests/state/sqlite-cost-review-integrity.test.ts` 经 `runAutomaticReconciliation` 自动/CLI 共用路径把过期且 spawn/owner 状态未知的 reservation 保守结算为 `unavailable`，保留最坏成本，第二次执行 appliedCount 为 0；所在文件 9/9 通过。
- Dashboard 并行只读：`tests/core/dashboard-server.test.ts` 使用生产同型 `openReadonly` store，在 writable store 并行更新时连续 HTTP GET 成功并读到最新状态，POST 返回 405；`tests/state/sqlite-readonly-busy.test.ts` 另验证 query-only store 不改变数据库字节和 sidecar 集合，并对 busy timeout 分类。定向 Dashboard 1/1、SQLite 边界 2/2 通过。
- actual-path 冲突阻断：`tests/state/sqlite-stage6-integrity.test.ts` 5/5 覆盖同文件、父子路径、estimated/actual 交叉与并发唯一 owner；`tests/core/stage-scheduler.test.ts` 的 disposable Git 集成场景验证不同 hunk 写入同一文件仍暂停，PauseRecord reason 为 `runtime_undeclared_actual_path_conflict`，目标分支不前进。定向 6/6 通过。

### 当前安全与一致性契约

- Node 支持区间统一为 `>=24.0.0 <25.0.0`，README、doctor、engines 和 CI matrix 一致。
- SQLite writer 设置 busy timeout；Dashboard 使用 read-only/query-only 连接，仅允许 localhost，并且没有审批、重试、取消、恢复或配置写接口。
- 暂停必须创建不可变 PauseRecord；恢复要求精确 `--confirm-pause <id>`，错误、过期或缺失记录均 fail closed。
- Provider 调用先原子保留最坏成本；未知 money usage 不释放 reservation，过期 lease 只能保守 reconcile 为 unavailable。
- WorkerResult 保存不可变 provenance；实际写路径在任务后处理和 integration 前都必须取得 claim，冲突时暂停。
- default、simple 和 token-efficient 都必须对最终 integrated tree 做完整 Review；输入超过 bytes/lines 运维代理上限时标记 coverage incomplete 并暂停，不能截断后宣称 complete。
- Pi 0.82.1 的本机帮助和适配器代码确认澄清进程支持 `read,grep,find,ls` 原生 allowlist，并有 pre-tool-call guard；本轮未真实调用 Pi，真实 CLI 行为仍属于下一次授权运行的观察项。

### 2026-07-28 历史真实证据

旧候选曾记录 DeepSeek Flash 完整自动链 257,814 total tokens、0.003455004 USD，健康检查 442 tokens、0.00006454 USD；首项真实施工发生在计量修复前，费用不可恢复并标记 unavailable。Codex CLI 当时没有结构化 token 回传。旧回归为 67 文件／920 项，Glue disposable 自动链为 7/7 阶段。

这些数字只说明旧候选在当时的环境和代码上运行过，不是 2026-08-02 当前树的真实回归结果，也不能证明 Token 节省比例。原始历史入口见 `HANDOFF-2026-07-28-CANDIDATE-CLOSURE.md` 和 `HISTORY.md`。

### sequential A/B 效果声明门

若要宣称相对纯 Codex 的节省比例，必须由用户另行明确授权、设置成本上限并使用一次性仓库，按照 `REAL-PROVIDER-AB-RUNBOOK.md` 完成同任务 sequential baseline 与 orchestrated candidate：

1. 最终文件、测试、run、stage、task、attempt 和目标分支均正确；
2. 不把 paused、conflict、waiting_decision、部分 approved 或 incomplete review coverage 当作完成；
3. 正确性不低于 baseline；
4. 使用 Provider 可核验数据，不把 bytes/lines、Worker 自报或 synthetic token 当作真实 token；
5. 没有通过增加大量 Pi token、失败重试或未计量成本伪造收益；
6. 报告原始计量、失败、恢复和未计量项。

在这些条件完成前，当前版本只能称为“fake/disposable 全回归通过”，不能称为“当前私人真实运行通过版”或“已证明节省 X% Token 的 A/B 发布版”。
