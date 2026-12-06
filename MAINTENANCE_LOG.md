# Antigravity Telemetry — Maintenance Log

All notable maintenance updates, optimizations, and version bumps for `agy-telemetry` are documented in this file in reverse chronological order per `AGENTS.md`.

---

## [v1.5.0] - 2026-12-06 14:54

### Summary
- **新增云端项目（Cloud Sessions）上下文用量、展开明细与全量历史统计支持**：
  - **背景**：云端会话由远程后端托管，`state.contextWindowUsage` 与 `state.costSummary` 均为空、本地不存在 `transcript.jsonl`，且 `getCascadeTrajectory` 在云端代理下返回 `unimplemented` 导致长对话无法回填早期步骤，进而使上下文占比、容量、展开明细以及长对话总用量缺失或偏小。
  - **实现**：
    1. 在 [lib/telemetry-core.js](lib/telemetry-core.js) 新增 `resolveStepMaxContextTokens`、`resolveFallbackMaxContextTokens`、`computeStepChatWeights`、`apportionChatBreakdown`、`ingestTrajectoryStepsHistory` 与 `sessionStepHistory` 增量历史缓存：当 `state.contextWindowUsage` 缺失时，直接从最新有效 `plannerResponse` 的 `modelUsage`（`inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`）读取真实上下文已用 token 数，并从 `metadata.modelInfo.maxTokens`（及 `truncationThresholdTokens` / 模型家族兜底）读取模型最大上下文容量。
    2. 在缺乏 `tokenGroups` 的云端会话中，通过首轮基准请求自动推算固定「指令与工具 (估算)」占比并拆分出「对话消息」，结合全量步骤权重继续提供可展开的「用户输入 (估算) / 模型回复 (估算) / 工具记录 (估算)」明细与进度条展示（弹窗标题附带轻量的「推算」标记），同时将早期步骤的模型耗时、工具耗时、TTFT、输出采样与轮次无重复合并入「会话统计」与「Token 用量」。
    3. 在 [index.js](index.js) 捕获 `createAgentStateProviderForConvo` 并在 `maybeBackfillHistory` 中新增 `backfillViaStreamPages` 兜底：当 `getCascadeTrajectory` 在云端返回未实现或空数据时，自动通过独立临时流调用 `requestPageUpdate` 分页拉取第 0 步起历史轨迹（`PAGE_SIZE = 300`），写入全量缓存后立即释放临时流，不干扰当前界面滚动与 DOM。
- **版本升级 (`1.4.0 -> 1.5.0`)**：同步更新 `package.json`、`agy-plugin.json`、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.5.0.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 新增云端上下文用量/上限推算、`sessionStepHistory` 全量合并与云端推算视图渲染逻辑。
- `agy-telemetry/index.js` — 捕获 `createAgentStateProviderForConvo`，新增 `backfillViaStreamPages`（`requestPageUpdate` 分页回填）及 `.agy-pop-est-tag` 样式。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.4.0` 升至 `1.5.0`，更新插件描述。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.5.0` 版本断言，新增云端无 `contextWindowUsage` 上下文推算与展开渲染测试、以及 `getCascadeTrajectory` 未实现时 `requestPageUpdate` 分页回填 VM 集成测试（共 22 项）。
- `agy-telemetry/dist/agy-telemetry-v1.5.0.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.4.0` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.5.0` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check lib/transcript.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `22 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.5.0.zip | v1.5.0 | files=7 | size=40764 | sha256=ddb30f3f22a341584ee4d1504983b38fde570adc52342d253d0f1da828bb31c6`。
- 实机云端会话只读核验（`127.0.0.1:9794`，`fc93ee53-af22-47f8-86b6-9d5470b3628b`）-> `computeMetricsCore` 成功输出 `ctxUsed: 78920, ctxMax: 1048576, ctxPct: 8, ctxEstimated: true, instructionTokens: 20826, chatTokens: 58094, totalTokens: 23116083, cacheHitPct: 95, modelName: "gemini-4-neon-high"`。

---

## [v1.4.0] - 2026-12-03 23:16

### Summary
- **新增「快速双击上下文按钮触发 `/compact` 压缩当前对话上下文」功能**：
  - **实现**：
    1. 在 [lib/telemetry-core.js](lib/telemetry-core.js) 新增 `buildCompactItems` 与 `canTriggerCompact`，按 Antigravity 原生 `slashCommand`（`name: "compact"`, `type: 1`, `icon: "collapse_all"`）格式构造请求载荷，并在上下文浮窗底部补充简短提示。
    2. 在 [index.js](index.js) 为顶栏上下文占比按钮（`[data-kind="context"]`）绑定 `dblclick` 交互（跳过二次点击的浮窗开关抖动并自动收起浮窗），通过当前分屏容器内编辑器 React Fiber 定位 `sendQueuedMessage`（及 `slashCommandItems` 中原生 `compact` 定义，并保留 `sendUserCascadeMessage` + Redux `modelSelection` 兜底），在不清空或干扰用户当前输入框草稿、附件与批注的前提下直接触发原生 `/compact`。
    3. 增加并发锁与 3 秒防抖冷却、运行中保护（`status` 为 `RUNNING`/`CANCELING`/`BUSY` 时拒绝打断并提示等待）与空对话校验，并新增轻量状态提示浮条（`#agy-telemetry-toast`）与按钮脉冲反馈。
- **版本升级 (`1.3.6 -> 1.4.0`)**：同步更新 `package.json`、`agy-plugin.json`、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.4.0.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 新增 `buildCompactItems`、`canTriggerCompact` 及上下文浮窗双击压缩提示。
- `agy-telemetry/index.js` — 新增 `findComposerPropsInRoot` / `findComposerProps`、`triggerCompact`、`showCompactToast`、双击监听与资源清理。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.6` 升至 `1.4.0`，更新插件描述。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.4.0` 版本断言，新增 `buildCompactItems`、`canTriggerCompact`、提示文案及 VM 双击 `/compact` 与防重入/忙态保护测试（共 20 项）。
- `agy-telemetry/dist/agy-telemetry-v1.4.0.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.6` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.4.0` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check lib/transcript.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `20 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.4.0.zip | v1.4.0 | files=7 | size=36814 | sha256=d5b79fb0dedd14caef83238da6af58de9966d760b893dbf3069dc693002ecd38`。
- 实机 CDP DOM 只读核验（`127.0.0.1:8857`）-> 成功在当前对话面板定位编辑器 Fiber（`matchedCascade: true, hasCompactCmd: true, sendDisabledReason: null`）。

---

## [v1.3.6] - 2026-11-21 23:27

### Summary
- **引入 `transcript.jsonl` 本地历史账本直读 + 顶部全量轨迹回填双保险**：
  - **背景**：`v1.3.5` 仅依靠从聊天面板容器向上翻找 60 层 Fiber 获取 `getCascadeTrajectory`，但软件将该入口挂载在更靠近最顶层根组件处（超过 60 层），导致未触发历史回填。同时用户建议直接读取软件已落盘的对话记录 `transcript.jsonl` 作为完整历史主来源。
  - **实现**：
    1. 新增 [lib/transcript.js](lib/transcript.js)：在后台进程直接按对话 ID 读取 `.gemini/antigravity/brain/<cascadeId>/.system_generated/logs/transcript.jsonl`（含目录穿越防护与基于 `mtimeMs + size` 的增量缓存），提取第 0 步起全部 `PLANNER_RESPONSE` 的 `step_index`、Token 用量及出现过的 `model` 列表。
    2. 升级 [lib/cdp.js](lib/cdp.js) 与 [index.js](index.js)：通过 `Runtime.addBinding` (`__agyTelemetryFetchTranscript`) 与 `window.__agy_telemetry_apply_transcript` 在页面与后台之间按需同步本地历史账本（签名为一致时自动跳过），不受界面重启、版本内部接口变化或页面安全策略阻拦。
    3. 升级 [lib/telemetry-core.js](lib/telemetry-core.js)：按 `step_index` 与实时切片 `stepsInSlice` 去重合并（实时切片有更细的思考/回复拆分时优先保留实时条目，更早历史步骤直接采用 `transcript.jsonl`，同时把历史出现过的模型合并进 `modelNames`）。
    4. 同时保留并修复前端全量轨迹兜底：放开 `extractProviderFromEl` 上溯上限（400 层）并新增 `#root` 广度扫描，以及 `PROD_UI` 缺早期用量时自动切换 `verbosity: 3` (`FULL`) 与 `generatorMetadata` 补全。
- **版本升级 (`1.3.5 -> 1.3.6`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.6.zip`。

### Files Changed
- `agy-telemetry/lib/transcript.js` — 新增 `transcript.jsonl` 本地安全解析与缓存模块。
- `agy-telemetry/lib/cdp.js` — 新增 `Runtime.bindingCalled` 监听并按 `signature` 增量下发历史摘要至页面。
- `agy-telemetry/lib/telemetry-core.js` — 在 `computeMetricsCore` 与 `collectSessionModels` 中按步骤号无重复合并 `transcript.jsonl` 与实时切片；增强 `ingestTrajectoryStepsUsage` 的 `generatorMetadata` 兜底。
- `agy-telemetry/index.js` — 接入 `createTranscriptReader`、页面侧 `requestTranscriptSync` / `__agy_telemetry_apply_transcript`，放开 Fiber 上溯限制并新增顶层扫描与 `verbosity: 3` 自动重试。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.5` 升至 `1.3.6`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.6` 版本断言，新增 `transcript.jsonl` 读取与缓存、离线账本合并去重、CDP 绑定通信、75 层深 Fiber 与 `verbosity: 3` 重试等 5 项测试。
- `agy-telemetry/dist/agy-telemetry-v1.3.6.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.5` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 更新 `v1.3.6` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check lib/transcript.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `18 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.6.zip | v1.3.6 | files=7 | size=34007 | sha256=558256832fac4dbf58d6a7730092543c622e1996c7571109c9686d322f050d3c`。

---

## [v1.3.5] - 2026-11-21 22:51

### Summary
- **主动回填全量历史轨迹以彻底解决长对话 Token 总额与模型历史缺失问题**：
  - **背景**：普通用户界面下 `state.costSummary` 为空，且软件重启/重新打开长对话时 `stepsInSlice` 仅加载最后 ~50 步，导致老步骤 Token 与早期切换模型全部漏算。
  - **实现**：在 [index.js](index.js) `extractProviderFromEl` 中向上遍历至多 60 层 Fiber 捕获宿主内置的 `getCascadeTrajectory` 方法；新增 `maybeBackfillHistory(cascadeId, state)`，当检测到 `sliceStart > 0` 或 `totalStepsLength > stepsInSlice.length` 时自动异步调用一次 `getCascadeTrajectory({ cascadeId })` 分页拉取第 0 步起的完整 `trajectory.steps` 与 `trajectory.generatorMetadata`（含 30s 失败冷却与防重入保护），并通过 [lib/telemetry-core.js](lib/telemetry-core.js) 导出的 `ingestTrajectoryStepsUsage`（容量上限提升至 5000 步）与 `collectSessionModels` 合并进 `sessionUsageHistory` 与 `sessionModelHistory`，同时保持对当前实时切片的无重复去重叠加。
- **版本升级 (`1.3.4 -> 1.3.5`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.5.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 抽出并导出 `recordStepUsage` / `ingestTrajectoryStepsUsage`，将 `stepUsageMap` 上限提升至 `5000` 步。
- `agy-telemetry/index.js` — 捕获 `getCascadeTrajectory` 并新增 `maybeBackfillHistory` 后台全量轨迹补齐与 `__agy_telemetry_dispose` 清理。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.4` 升至 `1.3.5`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.5` 版本断言，并新增 `ingestTrajectoryStepsUsage` 全量回填与实时切片去重合计测试。
- `agy-telemetry/dist/agy-telemetry-v1.3.5.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.4` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.3.5` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `13 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.5.zip | v1.3.5 | files=6 | size=29859 | sha256=42774224bd3ce15931e20ab43fa7e17877772d358696738fd6fbb41b`。

---

## [v1.3.4] - 2026-11-21 22:35

### Summary
- **修复长对话下「Token 用量」总额远小于实际会话总用量的问题**：
  - **根因**：Antigravity `StreamAgentStateUpdates` 默认使用 `initialStepsSlice = { startIndex: -50 }` 仅向前端下发最近约 50 步轨迹切片（`stepsInSlice`），此前插件仅累加 `stepsInSlice` 内的 `modelUsage`，导致长对话滑出窗口的早期数百步（如 81.5M 中的前 ~64.5M）完全漏算。
  - **修复**：在 [lib/telemetry-core.js](lib/telemetry-core.js) 中新增 `resolveCostSummaryTokens` 与 `readCostSectionTokens`，优先读取宿主 `state.costSummary.total.cumulativeTotal`（及 `turnCosts` / `total.turn` 回退，兼容 Protobuf-ES `BigInt` 数值）获取从第 0 步起的后端全量累计 Token；同时新增 `sessionUsageHistory`（在 [index.js](index.js) 按会话缓存每步 `modelUsage`），即便在无 `costSummary` 的场景下也能跨 50 步滑窗保留已观测步骤用量。
- **版本升级 (`1.3.3 -> 1.3.4`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.4.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 新增 `toNumTok`、`readCostSectionTokens`、`resolveCostSummaryTokens` 与 `sessionUsageHistory` 跨滑窗去重累加，在 `computeMetricsCore` 中优先采信宿主全量 `costSummary`。
- `agy-telemetry/index.js` — 新增 `sessionUsageHistory` 状态传入 `computeMetricsCore` 并在 `__agy_telemetry_dispose` 清理。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.3` 升至 `1.3.4`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.4` 版本断言，并新增 `costSummary.total.cumulativeTotal`（含 `BigInt`）、`turnCosts` 回退与 `sessionUsageHistory` 跨 50 步滑窗累计测试。
- `agy-telemetry/dist/agy-telemetry-v1.3.4.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.3` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.3.4` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `13 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.4.zip | v1.3.4 | files=6 | size=29042 | sha256=6d0e5e1223a86b5136d4c418925f6942c5c16d35192e93f46f41341be1ae3d39`。

---

## [v1.3.3] - 2026-11-19 11:13

### Summary
- **修复多模型历史在真实宿主环境下无法检测的根因**：核查 Antigravity 前端代码后发现，宿主 `StreamAgentStateUpdates` 固定使用 `initialGeneratorMetadatasSlice = { startIndex: -1 }` 仅下发最新 1 条 `generatorMetadata`，导致此前仅遍历 `generatorMetadatasInSlice` 的实现永远无法感知会话早先切换过的模型。
- **新增四源聚合与枚举名称自学习 (`collectSessionModels`)**：在 [lib/telemetry-core.js](lib/telemetry-core.js) 中整合 4 路信号（`sessionModelHistory` 持久化缓存、`state.costSummary.turnCosts`、`state.trajectorySlice.stepsInSlice` 的 `generatorModel` / `modelUsage.model` / `requestedModel.choice` / `modelInfo`，以及 `generatorMetadatasInSlice`）；结合 React Context 中同级 `userStatus.cascadeModelConfigData.clientModelConfigs`（含 `battleModeModelConfigs`）将数值枚举还原为真实模型 ID 或标签，自动学习并按 slug（如 `"Gemini 4 Hydrogen (High)"` 与 `"gemini-4-hydrogen-high"`）去重升级，避免同一模型重复计入。
- **前端配置捕获与超窗历史持久化**：在 [index.js](index.js) `extractProviderFromEl` 中顺带捕获 `clientModelConfigs`，并在本地 `localStorage`（`agy_telemetry_model_history_v1`，限制 80 个会话 / 100 条映射且带快照去重写入）持久化会话模型历史，防止对话超过 50 步滚动出 `stepsInSlice` 后丢失早期模型。
- **版本升级 (`1.3.2 -> 1.3.3`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.3.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 新增 `collectSessionModels` 及模型枚举映射、自学习、slug 去重与多源合并逻辑，替换 `computeMetricsCore` 原单源模型收集。
- `agy-telemetry/index.js` — 新增 `captureClientModelConfigs`、`loadModelHistory`/`persistModelHistory` 及 `__agy_telemetry_dispose` 清理。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.2` 升至 `1.3.3`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.3` 版本断言，新增真实单条 `generatorMetadatasInSlice` + 历史 `stepsInSlice` 枚举还原、同模型 slug 去重、`costSummary`/别名回退及 50 步滑窗后 `sessionModelHistory` 保留测试。
- `agy-telemetry/dist/agy-telemetry-v1.3.3.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.2` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.3.3` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `12 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.3.zip | v1.3.3 | files=6 | size=28069 | sha256=6606be2c74e176a36918082f4cf07146d3a78088a54db088b8bf9987b0d5469c`。
- 注：本次未向运行中的 Antigravity CDP 实时实例注入测试；`generatorMetadatasInSlice` 单条切片机制已通过 `language_server.exe` 内嵌前端源码核实，多源模型合并逻辑经单元测试与隔离守护进程测试验证。

---

## [v1.3.2] - 2026-11-16 22:11

### Summary
- **支持鼠标左键点击锁定展开（不自动收起）**：在 [lib/telemetry-core.js](lib/telemetry-core.js) 与 [index.js](index.js) 中将悬停预览（`hoveredExpandKey`）与点击固定（`pinnedExpandKeys`）状态解耦。左键点击弹窗内任意可展开触发行（`.agy-pop-trigger`，如 `对话消息`、`规则与定制`、`响应模型`）后会将对应抽屉锁定展开（`data-pinned="true"`）并同步锁定外层弹窗（`activeState.pinned = true`），移开鼠标或移出弹窗均不会自动收起；再次左键点击同一行可手动收起，且支持同时锁定多个抽屉；点击弹窗外区域、按 `Escape` 或再次点击顶栏按钮会整体关闭并重置锁定状态。
- **交互提示完善**：为 `.agy-pop-trigger` 增加 `cursor: pointer` 与 `user-select: none`；点击展开区内部明细文本不会误触发折叠。
- **版本升级 (`1.3.1 -> 1.3.2`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.2.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — `renderPopoverHtmlCore` 新增 `options.pinnedKeys` 支持并在 `.agy-pop-expandable` 上输出 `data-open` 与 `data-pinned` 属性。
- `agy-telemetry/index.js` — 新增 `pinnedExpandKeys` / `suppressedHoverKey` 状态与 `pop` 左键点击事件委托（`e.button === 0`）、`syncExpandAttributes()` 同步以及 `.agy-pop-trigger` 光标样式。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.1` 升至 `1.3.2`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.2` 版本断言并新增多抽屉同时锁定（`pinnedKeys`）渲染单元测试。
- `agy-telemetry/dist/agy-telemetry-v1.3.2.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.1` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.3.2` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `11 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.2.zip | v1.3.2 | files=6 | size=24520 | sha256=80ee91816bc56bd6c71db5a6c52a59566073eb91d483af95137c536e344c68da`。
- 注：本次未向运行中的 Antigravity CDP 实时实例注入测试，点击锁定与多抽屉并发渲染基于语法检查、隔离守护进程与单元测试验证。

---

## [v1.3.1] - 2026-11-16 22:07

### Summary
- **重构悬停展开视觉样式（纯净透明底 + 1px 中性树状细线）**：彻底移除 `.agy-pop-drawer-card` 的灰色底色块、`border-radius` 圆角与彩色 `2px` 左边框，改为完全透明背景 + 直角 `1px` 中性浅灰左引导线（`margin-left: 3.5px; padding-left: 11px;` 精确对齐父行圆点正下方与文字左边缘）；移除触发行悬停灰色底块，改为柔和提亮标签与 `+N` 徽章文字颜色并旋转箭头，融入原弹窗排印。
- **版本升级 (`1.3.0 -> 1.3.1`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.1.zip`。

### Files Changed
- `agy-telemetry/index.js` — 调整 `.agy-pop-trigger`、`.agy-pop-badge`、`.agy-pop-drawer-card` 与 `.agy-pop-drawer-models` 样式为透明底与 `1px` 中性树状引导线。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.3.0` 升至 `1.3.1`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.1` 版本断言。
- `agy-telemetry/dist/agy-telemetry-v1.3.1.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（自动清理旧 `v1.3.0` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.3.1` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `11 passed; 0 failed`。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.1.zip | v1.3.1 | files=6 | size=24156 | sha256=c195d728e1ad8518e85794beb349ccb81ea6c9094b9478ec37f65d838e8bcf09`。
- 注：本次未向运行中的 Antigravity CDP 实时实例注入测试，样式调整与交互逻辑经语法检查、隔离守护进程与单元测试验证。

---

## [v1.3.0] - 2026-11-16 22:01

### Summary
- **多模型会话展示与悬停展开**：在 [lib/telemetry-core.js](lib/telemetry-core.js) 中从 `generatorMetadatasInSlice`（及空数据时回退 `stepsInSlice.metadata`）收集同会话所有去重模型名称 `modelNames` 与最近激活模型 `modelName`；默认单行保持显示最近使用模型，当存在多个曾用模型时在右侧追加 `+N` 胶囊徽章与微型折叠箭头 `›` 提示，悬停后在原弹窗内平滑展开显示 `正在使用` 与 `曾调用`（已去重并排除当前模型，完整折行显示不截断）。
- **对话消息与定制明细改为按需悬停展开**：将 `对话消息` 估算子项（`用户输入 (估算)`、`模型回复 (估算)`、`工具记录 (估算)` / 原生 `chatChildren`）以及 `规则与定制` 多子类明细从默认平铺改为紧凑折叠抽屉（`.agy-pop-expandable` + `.agy-pop-drawer` `grid-template-rows: 0fr -> 1fr`），默认主面板保持低高度整洁，鼠标悬停对应行时高亮行背景、旋转箭头并平滑展开带左侧细色条的微缩明细卡。
- **流式刷新抗抖动优化**：在 [index.js](index.js) 中使用事件委托管理 `expandedKey` 与悬停防抖计时器，并在 `updateBar` / `showPopover` 增加 `pop.__agyLastHtml` 比对，确保流式生成期间正在悬停展开的抽屉不会折叠或闪烁。
- **版本升级 (`1.2.0 -> 1.3.0`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.3.0.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 收集 `modelNames`、新增折叠箭头图标 `ICONS.chevron`、`renderPopoverHtmlCore` 支持 `options.expandedKey` 与 `models` / `chat` / `custom` 悬停抽屉 HTML。
- `agy-telemetry/index.js` — 新增 `.agy-pop-trigger` / `.agy-pop-badge` / `.agy-pop-chevron` / `.agy-pop-drawer` 等样式、悬停事件委托与 `pop.__agyLastHtml` 增量更新及清理。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.2.0` 升至 `1.3.0`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.3.0` 版本断言，更新折叠抽屉结构断言，并新增多模型会话追踪（`+N` 徽章、`正在使用`/`曾调用` 去重切换、多模型渲染）测试。
- `agy-telemetry/dist/agy-telemetry-v1.3.0.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包（并清理旧 `v1.2.0` 包）。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.3.0` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `11 passed; 0 failed`（含多模型 `+N` 徽章与 `正在使用`/`曾调用` 展开测试、5 分类与估算抽屉渲染、稳态 CDP、30s 宽限期、隔离守护进程生命周期与 `--once` CLI 测试）。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.3.0.zip | v1.3.0 | files=6 | size=24171 | sha256=5bd814a9f32ac9ca61a4b1009461d7a4761322af6c32a25fb6b76db91cbe2175`。
- 注：本次未向运行中的 Antigravity CDP 实时实例注入测试，悬停交互与样式基于静态语法校验、隔离守护进程与渲染单元测试验证。

---

## [v1.2.0] - 2026-11-15 16:15

### Summary
- **上下文窗口拆解由 3 类扩展为 5 大顶层分类（覆盖全部 11 种 `exa.cortex_pb.TokenType` 0..10）**：新增 [lib/telemetry-core.js](lib/telemetry-core.js) 并集成至 [index.js](index.js)，将 `cwu.tokenGroups` 精确映射为 `系统提示词`（`1` / `system`）、`规则与定制`（`3, 5, 6, 8, 9, 10` / `rule|skill|subagent|workflow|plugin|flow`）、`工具定义`（`2, 4` / `tool|mcp`）、`对话消息`（`7` / `chat|message`）与 `其他上下文`（`0` 及未识别兜底）；支持递归统计 `TokenGroup.children` 并避免重复计数，同时收集 `customBreakdown` 与 `chatChildren` 细项。
- **新增 `对话消息` 估算子项拆解**：基于 `state.trajectorySlice.stepsInSlice` 中 `userInput`、`plannerResponse`（统计 `response` + `toolCalls`，剔除不保留在多轮上下文中的 `thinking`/`rawThinking`）与工具/其他步骤的内容权重（含 base64/二进制附件固定元数据权重上限），使用最大余数法按比例分配 `chatTokens` 确保子项之和精确等于 `chatTokens`；权重为 0 或缺失步骤时自动省略估算行。
- **上下文弹出框视觉升级**：堆叠进度条扩展至 5 种区分色（仅渲染 `> 0` 分段）；顶层行常驻展示 `系统提示词`、`工具定义`、`对话消息`，`> 0` 时展示 `规则与定制`（多子类时附带缩进明细）与 `其他上下文`；`对话消息` 下方渲染缩进估算子行 `用户输入 (估算)`、`模型回复 (估算)`、`工具记录 (估算)` 并使用 `≈~` 前缀区分。
- **版本升级 (`1.1.0 -> 1.2.0`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出、`test/agy-telemetry.test.js` 与分发包 `dist/agy-telemetry-v1.2.0.zip`。

### Files Changed
- `agy-telemetry/lib/telemetry-core.js` — 新增纯函数核心模块，包含 11 种 `TokenType` 分类映射、递归 `children` 汇总、`stepsInSlice` 对话估算与弹出框 HTML 渲染。
- `agy-telemetry/index.js` — 嵌入 `lib/telemetry-core.js` 替代内联计算与渲染逻辑，并新增 `.agy-pop-row-indent` 子行缩进样式。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.1.0` 升至 `1.2.0`。
- `agy-telemetry/test/agy-telemetry.test.js` — 同步 `1.2.0` 版本校验，并新增 4 项单元测试覆盖全部 11 种 `TokenType`、名称兜底、`children` 递归防重、`chatTokens` 按比例拆分（含零权重/空步骤边界）与 5 色弹出框渲染。
- `agy-telemetry/dist/agy-telemetry-v1.2.0.zip` — 由 `scripts/package.py` 构建并校验通过的新版本分发包。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新增 `v1.2.0` 维护条目。

### Verification
- `node --check index.js; node --check lib/cdp.js; node --check lib/service.js; node --check lib/telemetry-core.js; node --check test/agy-telemetry.test.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `10 passed; 0 failed`（含全部 11 个 `TokenType` 映射、名称兜底、`children` 递归防重、`chatTokens` 比例估算与边界测试、5 分类弹出框渲染、稳态 CDP、30s 宽限期、隔离守护进程生命周期及 `--once` CLI 测试）。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.2.0.zip | v1.2.0 | files=6 | size=22462 | sha256=6bd132147265c3b0a26a39d14c6901ef0bccb4bd7fd90693ea283845ef666f22`。

---

## [v1.1.0] - 2026-11-15 00:56

### Summary
- **消除常驻期高频 `powershell.exe` 轮询与无效页面 WS 重复重连**：重构 [lib/cdp.js](lib/cdp.js)，仅在未发现端口或连续 CDP HTTP 探活失败时按退避间隔（5s–15s）调用系统进程校验；稳定期改由浏览器级 CDP WebSocket (`Target.setDiscoverTargets`) 实时感知页面创建/销毁并配合 15s 轻量 HTTP 兜底。新增 `data:` 过滤与 `ignoredTargets` 缓存，彻底修复此前对闪屏页及非聊天页每 3s 反复建立 WebSocket 并执行 `Runtime.evaluate` 的资源浪费。
- **完善超时保护与 30s 宿主退出防抖**：`inspectAntigravity()` 超时/异常返回 `null` 时跳过离线否决（不触发 `onHostGone`），仅在连续 30s 以上既无法连通 CDP 又确认宿主进程不存在时才退出。
- **新增 `--once` 单次注入退出模式与注入清理强化**：在 [index.js](index.js) 与 `CdpController.injectOnce()` 中新增 `--once` 参数，单次注入就绪目标并持久化 `Page.addScriptToEvaluateOnNewDocument` 后即清理连接以退出码 `0` 退出；强化 `window.__agy_telemetry_dispose` 清理前端缓存 `Map/Set`；守护进程轮询周期调整为 5s。
- **版本升级 (`1.0.4 -> 1.1.0`)**：同步更新 `package.json`、`agy-plugin.json`、`/health` 输出与分发包，补充测试与打包脚本。

### Files Changed
- `agy-telemetry/lib/cdp.js` — 零常驻 PowerShell 探活、`Target.setDiscoverTargets` 事件驱动同步、`ignoredTargets` 非匹配页缓存、超时安全处理、30s 宽限期与 `injectOnce()`。
- `agy-telemetry/lib/service.js` — 支持 `AGY_TELEMETRY_STATE_FILE` 环境变量以隔离测试状态文件。
- `agy-telemetry/index.js` — 新增 `--once` 模式，守护进程轮询间隔调整为 5s，完善 `__agy_telemetry_dispose` 缓存清理。
- `agy-telemetry/package.json`, `agy-telemetry/agy-plugin.json` — 版本由 `1.0.4` 升至 `1.1.0`，补充 `homepage`。
- `agy-telemetry/test/agy-telemetry.test.js`, `agy-telemetry/scripts/package.py`, `agy-telemetry/dist/agy-telemetry-v1.1.0.zip` — 新增 6 项单元测试/生命周期/`--once` 测试及打包校验脚本并生成分发包。
- `agy-telemetry/MAINTENANCE_LOG.md` — 新建并记录 `v1.1.0` 维护条目。

### Verification
- `node --check index.js && lib/cdp.js && lib/service.js` -> 全部通过（exit 0）。
- `node --test test/agy-telemetry.test.js` -> `6 passed; 0 failed`（含稳态 0 次 `inspect()` 校验、非匹配页不重连 WS、超时不触发 `onHostGone`、30s 宽限期、隔离守护进程全生命周期与 `--once` CLI 端到端测试）。
- `python scripts/package.py` -> `[OK] agy-telemetry-v1.1.0.zip | v1.1.0 | files=5 | size=18804 | sha256=5ae0d443297fc10e7bfb55a7f88e598833f5237d7c9268b0f3fe797c2dce6df9`。
