# 50 · MCP 交互改造实施——按 docs/49 §6 规划落地（代码已改，全量回归通过）

> 2026-09-11 自 `docs/` 迁移至 `docs/archive/`（`docs/` 现为面向 LLM 的操作手册 wiki，见 `docs/wiki/00_index.md`）。
>
> **实施日期**：2026-09-11。**上游规划**：[`49_mcp_interaction_assessment.md`](49_mcp_interaction_assessment.md) §6（六项改造方向）。
> **验证**：331/331 单测（新增 `periodicity.test.ts` 9 项 + `docs49-refactor.test.ts` 8 项 + solve-xt 扩展）；`npm run e2e:mcp` 19/19；`npm run session` 真实 SHELXT 全流程转录零 error（`session-2026-09-11T05-24-51.md`）。

---

## 0. 一句话结论

docs/49 §6 的 P0×3 + P1×2 全部落地（P1-6 真实 LLM-in-loop 测试仍待接模型）：程序不再替 LLM 下结论（分类全部 provenance 化、祈使句清零、择手参数化），也不再对周期性保持沉默（HM 空间群/对称操作/每胞成分/不对称单元标注进入所有全局出口）。端到端实测还额外抓到并修复了两个真 bug（打包后 symmlib 路径 ENOENT、请求手缺失时择手记录丢失）。

## 1. P0-1 输出分层：data 与 verdict 彻底分离（§6.1）

**响应形状**（`menu-tool.ts` select 成功路径）：

```
{ node, option, index,
  message,            ← 单行短摘要（唯一通道，不再复制 3–4 份）
  result,             ← data 通道：测量值/坐标/表格/结构化对象
  verdict?,           ← 程序观点通道：规则分类/启发式标注，LLM 可整体忽略
  warning? }
```

- `structure_focus`：`result.focus = {env, coordination, summary}`（数据）；`verdict = {reliability, qpeakHints, initial?}`（观点）。
- `structure_extend`：`verdict = {reliability, substituents, substituentCaveat, initial?}`——取代基识别是几何规则分类，移入 verdict 并披露误标风险（incomplete 模型会把羧基 O 认成羟基，即 docs/49 §3.1 的 `hydroxyl(0.70)` 陷阱）。
- **provenance 全覆盖**（`reliability.ts`）：每个 `RiskFlag` 新增 `rule`（规则名）+ `threshold`（实际截断数值 vs 观测值）。例如 2.87Å Cu···C 现在回传：`rule: 'contactClass: dist > covalent-sum × 1.25 + 0.2 …'`、`threshold: 'bonded ≤ 2.81 Å; weak ≤ 3.61 Å; observed 2.87 Å'`——LLM 能重算而非采信。
- `geometry_coordination` 消息写明推选规则（argmin CSoM 距离），原始 `csomByGroup` 表随 result 给出。
- `template_match` 重做（§3.1 双层问题）：库内容披露（`data.library`：4 个 metal-cluster 模板 id+name + "matched 0 ≠ 库外不存在"边界说明）、扫描对象列表（`data.scanned`）、命中列表（`data.matched`）；取代基候选在 `verdict`。裸否定断言 `(no metal-cluster SBU matched)` 删除。

## 2. P0-2 祈使句清零 + 择手参数化 + Flack 去陷阱（§6.2）

- `reliability.ts` `renderAttention`：`do NOT count as a bond` 等全部改为规则陈述（"classification 'weak contact': … bond vs non-bond is not decided by this program"）；"possible solvent / likely incomplete" 超证据断言删除，只留模式事实。
- **择手参数化**（`runcore.ts`）：`collectResults(ctx, {hand})` / `solve(ctx, {program:'shelxt', hand})` / 菜单 `solve_xt {hand:'a'|'b'|'auto'}`。auto=程序规则默认值（规则原文回传）；`'a'|'b'` 为调用方拍板（`rule: "requested via inputs.hand='a' (caller decision)"`）；请求的手缺失 → 回退 auto 且两段原因如实拼接。
- **Flack 陷阱**（§3.3）：`handNotes()` 逐手标注——Flack≈0.5（±0.15）→"dataset carries no absolute-structure information (random value)"；中心对称空间群（查 symmlib HS 前导 '-'）→"absolute structure is undefined"。`handComparisonNotes()` 对两手化学式/空间群不同给出中性对照备注。e2e 实测：`B R1=0.23 I23 Flack=0.49 […] near 0.5 — … does not favor either hand`。

## 3. P0-3 周期性数据块（§6.3，新模块 `periodicity.ts`）

- **HM 空间群识别** `identifySpaceGroup()`：从 LATT+SYMM 构造操作组，**群闭包**（SHELX 语义 LATT>0 自动补反演，闭包补全 P2/m 类组合）后与 symmlib.xld（461 群）做规范化签名匹配 → HM 名/编号/晶系/点阵类型/中心对称/一般位置多重度/操作表达式。识别不到 → null（回退文件编码原文，不硬编）。实测：真实样品 `LATT -2`+11 SYMM → **I23 (#197, cubic, non-centrosymmetric, mult 24)**；改 LATT 2 → Im-3 (#204, mult 48)。
- **`structureOverview()` / `renderOverview()`**：HM 空间群 + 对称操作列表 + 晶胞含角度体积 + **不对称单元显式标注**（"what the model file contains, NOT the full cell"）+ 每胞成分（UNIT 指令权威；无 UNIT 回退对称展开并如实标注 "may be incomplete"）+ Z 估算（给化学式才算）/ Z′（仅当 asym 成分与化学式成整数比时给，否则写明 not derivable）。
- **接线**：新菜单项 `analysis → structure_overview`（可选 `inputs.formula`）；`analyzeStructure` 语义对象携带 `overview`；统计面板头改为 `sg=Im-3 (#204, cubic) … α= β= γ=`、`Atoms (asymmetric unit): 20 (Q peak: 0)`；`collectResults` 增加 `spaceGroupHM`（指标行 `sg=I23 (#197)`）；焦点环境 `spaceGroup` 同步 HM 名。
- 事实性备注机制：真实样品 UNIT 行五个元素全是 266（制备占位值）→ `note: "all element counts are equal (266) — a pattern typical of an un-updated pre-solution placeholder"`，如实解析数值、只陈述模式、不下化学结论。

## 4. P1-4 标签去评价化（§6.4）

- `solve_xt`：`SHELXT (auto space group, generally best) — dual-space` → `SHELXT — dual-space method, determines space group automatically, writes hand solutions _a/_b`；`solve_xs` 删除 "small molecule"。方法选择权与优劣判断交还 LLM。
- server `instructions` 重写：删除 `the typical route is prep -> solve … -> checkcif` 路线教学，只留能力 + 不变量 + 输出契约（data/verdict 语义）。
- `RECOMMENDED…Preferred over index` 三处重复收敛为参数描述一处；工具描述同步去重。

## 5. P1-5 响应瘦身（§6.5 + §5 次要发现）

- `show`/`perceive` 不再携带粘性 `lastResult`（§5.2 旧状态污染）。
- message 单通道：`result.message` 副本删除；`structure_summary`/`structure_focus`/`structure_extend`/`hkl_health`/`report_summary`/`template_match`/`prep` 的 `messages:[同文]` 复制删除；`report_summary` 的 message/summary/messages 三份复制收敛为 message + `result.panel`。
- **流程编号唯一来源**（§5.3）：主菜单标签去掉手写序号（消除 "3. squeeze — 5. …"），`flow.step` 统一为 prep1/solve2/refine3/collect4/squeeze5/checkcif6/analysis7/report8/project9。
- **计数口径统一**（§3.4/38 vs 31）：`collectResults.atomCount` 弃正则（会把 CELL/UNIT 计入）改 `parseIns` 非 Q 原子数，`qpeakCount` 单列；`discloseMetrics` 输出 `(31 atoms + 0 Q peaks, sg=I23 (#197))`。
- `maxIndex` 语义写明（§5.4）：`strongest reflection (max |F|): hkl=(0,6,0) F=40878.3`。

## 6. 实测抓出的两个额外 bug

1. **打包路径 ENOENT**：`dist/server.js` 里 symmlib.xld 以 `src/` 布局相对路径解析（`../..`）退到包外，首次 e2e 中 solve_xt/structure_summary 等整批 ENOENT。修复：多候选定位（src 布局/包根/cwd）+ `identifySpaceGroup` 表不可用时返回 null 不抛错（识别是 best-effort 润饰，不能拖垮主流程）。
2. **择手回退丢记录**：请求的手在对照表里但 `.res` 文件缺失时，旧逻辑 `chosenContent=null` 直接跳过整个披露块（handSelection/hands 全丢）。修复：只把「文件在手」的手纳入可选，回退 auto 并拼接两段原因。

## 7. 遗留与后续

- **P1-6 真实 LLM-in-loop 测试**（需用户批准接模型）：检验"真实 LLM 是否仍会采信 hydroxyl(0.70) 类误标"的唯一标准，本档案的 verdict 通道/provenance 是为其准备的观察面。
- `FocusEnvironment.spaceGroup` 已统一 HM 名；`structurePanel`/账本侧的旧调用面保持兼容（可选角度字段向后兼容）。
- e2e 断言更新两处以钉住新语义：`atomCount=2 非Q + 60 Q峰`（旧 77 为正则混计）、`Im-3 (#204`（HM 名替代 LATT 2）。
