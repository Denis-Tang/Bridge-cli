# Real Provider A/B Runbook

更新于 2026-12-12。尚未执行真实的同任务对照。本文不授权模型调用。

## 0. 重要声明

**本 runbook 本身不授权任何真实 Provider 调用。** 所有真实 A/B 测试必须在满足全部前置门（见 `REAL-PROVIDER-AB-PROTOCOL.md` 第 2 节）、且用户明确给出授权文本后，方可在一次性 disposable 仓库中执行。

在授权前，本 runbook 仅作为**参考文档**，不得执行其中任何涉及真实 Provider 的步骤。

## 1. 用户授权文本

在开始任何真实 A/B 操作前，用户必须明确给出以下授权（或等价表述）：

> "我授权在一次性 disposable 仓库中执行真实 Pi/Codex Provider A/B 测试。我了解这将消耗 API quota 并产生费用。我已确认 disposable 仓库不含真实项目凭据或敏感数据。"

**缺少上述授权，不得继续。**

## 2. Disposable 仓库准备

### 2.1 创建一次性仓库

```powershell
# 仅从已脱敏、已冻结的测试夹具创建临时副本，在目标项目之外操作
git clone "C:\path\to\sanitized-fixture" "C:\path\to\temp\.brainctl-dev\ab-disposable-YYYYMMDD-HHmmss"
```

**注意事项：**
- 副本路径必须在项目目录之外（如 `C:\path\to\temp\`）。
- 副本不得包含 `.env` 文件。若有，立即删除。
- 确认副本不含 API key、token、密码等凭据：
  ```powershell
  rg -l "(sk-|api_key|token|secret|password)" --ignore-case "C:\path\to\temp\.brainctl-dev\ab-disposable-*" -g "!.git" 2>&1
  ```
  若有命中，必须清理后再继续。

### 2.2 固定版本

```powershell
cd "C:\path\to\temp\.brainctl-dev\ab-disposable-YYYYMMDD-HHmmss"

# 确认版本和起点，记录保存在仓库之外
node --version
npm --version
git rev-parse HEAD
pi --version
codex --version
```

为每轮记录 Bridge 的提交、Node 版本、两个 CLI 的版本、实际模型和服务端标识。不能仅用目标项目的 package.json 版本代替 `modelInfo.providerVersion`。测试目录必须位于独立的 `.brainctl-dev` 子目录，在使用前另行确认其中不含真实项目和凭据。

### 2.3 创建目标分支

```powershell
git checkout -b ab-target
```

### 2.4 确认环境类型

确保所有命令在 disposable 环境中运行，环境变量或配置中不含生产/开发标识。

## 3. 执行顺序

严格按以下顺序执行，不得跳过或重排：

```
Mode 1 (Sequential Baseline) × 3 → Mode 2 (Default Orchestrated) × 3 → Mode 3 (Token-Efficient) × 3
```

每完成一轮，立即记录结果到 JSON 报告。在完成所有 9 轮前，不得修改任何参数。

## 4. 单轮执行与结果收集

### 4.1 开始前

每轮从同一份脱敏夹具的冻结提交创建全新副本，使用同名目标分支。保留前一轮证据，避免上轮数据库、缓存和 worktree 影响结果。使用以下只读命令核对初始状态。若起点不符、存在意外改动或额外工作树，停止本轮，核实原因。

```powershell
git rev-parse HEAD
git status --porcelain
git worktree list
```

### 4.2 运行测试

根据当前模式选择命令：

| 模式 | 命令（示例） |
|------|-------------|
| Sequential Baseline | 原始 Codex/Pi 调用入口，无编排 |
| Default Orchestrated | 显式传入 `--execution-mode default`，保留编排和逐任务审查 |
| Token-Efficient | 显式传入 `--execution-mode token-efficient`，保留阶段聚合审查 |

> **注意**：具体命令取决于项目实际 CLI 入口。必须在授权后、执行前确定并固定，不得在各轮间更改。

### 4.3 收集结果

每轮完成后，记录以下数据到 JSON 报告：

#### 必须记录

| 分类 | 字段 | 来源 |
|------|------|------|
| 标识 | runId | 生成随机/脱敏 ID |
| 标识 | mode | `sequential-baseline` / `default-orchestrated` / `token-efficient` |
| 标识 | repeatNumber | 1, 2, 或 3 |
| 标识 | timestamp | ISO 8601 开始时间 |
| 正确性 | runStatus | 观察最终状态 |
| 正确性 | stageStatus | 所有 stage 状态 |
| 正确性 | allTasksMerged | 检查所有任务是否 merged |
| 正确性 | targetBranchContentCorrect | 比对目标分支内容 |
| 正确性 | hasConflict | 是否有冲突 |
| 正确性 | hasPaused | 是否有 paused 任务 |
| 正确性 | hasWaitingDecision | 是否有 waiting_decision |
| 正确性 | hasMergeBlocked | 是否有 merge_blocked |
| 正确性 | hasLeftoverWorktree | 检查 `git worktree list` |
| 用量 | codex.inputTokens | Codex API response |
| 用量 | codex.outputTokens | Codex API response |
| 用量 | codex.cacheTokens | Codex API response |
| 用量 | codex.callCount | 统计 Codex 调用次数 |
| 用量 | pi.inputTokens | Pi API response |
| 用量 | pi.outputTokens | Pi API response |
| 用量 | pi.cacheTokens | Pi API response |
| 用量 | totalTokens | 所有 provider 总和 |
| 成本 | weightedCost | 按定价权重计算 |
| 时间 | wallTimeMs | `Date.now()` 差值 |
| 时间 | retryCount | bounded-retry 触发次数 |
| 时间 | failureCount | 任务/阶段失败次数 |
| 时间 | recoveryTimeMs | 恢复耗时 |
| 证据 | evidencePaths | 相对路径列表 |

#### 状态标签

每个 usage/cost 字段必须标注来源：

- `confirmed`：从 API response 提取的真实数据
- `estimated`：无 API 数据，基于 tokenizer 估算
- `unavailable`：Provider 未返回该字段
- `synthetic`：人工构造数据（仅限测试，真实 A/B 禁止使用）

**真实 A/B 必须全部为 `confirmed`。** 若任何字段非 confirmed，该轮标记为数据不完整，最终 A/B 判定为 FAIL。

### 4.4 证据文件

将以下内容保存到 `evidence/round-<mode>-<repeat>/`：

- `summary.json`：运行摘要
- `run.log`：运行日志（脱敏后）
- 其他相关输出

**证据路径规则：**
- 仅使用相对 POSIX 路径：`evidence/round-sequential-baseline-1/summary.json`
- 不得包含绝对路径（如 `D:\...`）
- 不得包含 `..`
- 不得包含反斜杠
- 不得包含用户名或项目真实路径

## 5. 停止条件

遇到以下情况，立即停止当前模式：

| 条件 | 处理 |
|------|------|
| 用户发出停止指令 | 停止并记录 cancelled |
| 连续两轮正确性 FAIL | 停止当前模式，记录 BLOCKED |
| 检测到凭据泄漏 | 立即停止全部，清理日志 |
| 检测到非 disposable 环境 | 立即停止，不记录任何结果 |

## 6. 离线验算

### 6.1 两种离线检查

```sh
npm run bench
npm run ab:compare -- --demo
```

第一条使用临时 Git 项目和模拟模型执行 3 组各 3 轮的调度实验，检查每个目标文件和最终审查覆盖。单并发组仍然使用调度器，不能替代真实实验的原始顺序基准。

第二条用内置合成数据演示统计和校验，最终状态是 `SYNTHETIC`。两条命令无需任何模型权限，也不能作为真实 A/B 通过的证明。

### 6.2 验证已有报告

报告格式见[结果模板](REAL-PROVIDER-AB-RESULT-TEMPLATE.json)。模板本身是 JSON Schema，需传入符合该结构的实验数据。

```sh
npm run ab:compare -- --report ./ab-results.json
npm run --silent ab:compare -- --report ./ab-results.json --json
```

| 退出码 | 含义 |
|---|---|
| 0 | `--demo` 的演示完成，或 `--report` 提交的 confirmed 数据通过内部一致性、正确性和效率校验 |
| 1 | 文件读取失败、JSON 无效、数据不一致、门槛未达到或将 synthetic 数据传入 `--report` |
| 2 | 命令参数错误 |

每组轮次从 1 开始连续编号，顺序可乱，至少 3 轮。保留失败轮并计入统计，取消轮单独计数。缺失或未确认的指标显示为 `n/a` 或 JSON 的 `null`。任务、质量门、验收指纹及模型与版本必须一致。任一轮正确性失败或取消都会阻止整份报告通过。效率门看相对顺序基准的 Codex 输入量或调用次数中位数，至少一项下降 30%。

失败项提供模式、轮次、JSON 字段路径和类别。工具不回显原文，也不读取 `evidencePaths` 指向的文件。**报告通过只说明所填数据通过校验。** 还须独立核验 G1–G5、Provider 原始计量、提交与证据文件的真实性。由本机模拟数据改写标签生成的报告不构成实测。

## 7. 判定标准

### 7.1 可申请"真实 A/B 已通过"

必须**同时**满足：

1. 前置门 G1-G5 全部满足。
2. 每组至少 3 轮，所有轮次完成，无 cancelled。
3. 每轮 C1-C9 正确性全部通过。
4. Codex input 或调用数下降 ≥30%。
5. 所有数据标签为 `confirmed`。
6. 使用 `--report` 验算结果为 PASS，并已独立核对证据原件。

### 7.2 必须判定 FAIL/停止

以下任一触发：

- 前置门未满足。
- 任一模式正确性 FAIL。
- 效率门未通过（下降 <30%）。
- 数据标签含 synthetic 或混合分类。
- Validator 退出码非 0。
- 连续两轮正确性 FAIL。
- 凭据泄漏风险。

## 8. 完成后清理

```powershell
# 离开 disposable 目录
cd "C:\path\to\sanitized-fixture"

# 删除 disposable 副本（可选，建议保留至验收完成）
# Remove-Item -Recurse -Force "C:\path\to\temp\.brainctl-dev\ab-disposable-*"
```

## 9. 版本历史

| 版本 | 日期 | 变更 |
|------|------|------|
| 1.0.0 | 2026-07-28 | 初始 runbook，对应 PROTOCOL v1.0.0 |
