# 实例 · HNO3_auto：从原始数据到双手解复核（真实数据走读）

> 数据：`samples/HNO3_auto.ins` + `HNO3_auto.hkl`（15184 个反射）。本篇所有数字都是真实回传值（同数据可用 `npm run e2e:mcp` 复跑）。
> 操作手册版路线见 [skills/new-dataset.md](../skills/new-dataset.md)；本篇演示"实际长什么样、决策点在哪"。

## 0. 环境（会话开始时 server 主动给你的）

第一次调用任意工具时，返回会多一个 `startup` 字段（每连接一次）：

```json
"startup": {
  "summary": "[startup self-check v0.3.0] READY\nworkspace=... data dir=... name=HNO3_auto (ins=y hkl=y res=n)\nbinaries: shelxt:ok shelxl:ok shelxs:ok shelxd:ok platon:ok",
  "ok": true, "binaries": [...], "docs": { "tiers": {...}, "whenToRead": {...} }
}
```

`ok:false` 时同一字段会给 `guidance`（本地发现目录 → `crystal_config` 持久化 → 复检），按它走即可。

## 1. 收数 + 立项

```
crystal_workspace {action:"import_data"}          # 数据已在 workspace 根 → 拷入 .crystal/origindata/，dataDir/name 自动切过去
crystal_menu {action:"select", option:"project"}
crystal_menu {action:"select", option:"project_new", inputs:{crystalName:"HNO3_auto"}}
```

`project_new` 之后任务目录 `.crystal/projects/HNO3_auto/HNO3_auto/` 就位，工作区 README 进度区自动出现该项目。

## 2. 求解（SHELXT 双手 → 收集）

```
select prep
select solve          # 仅导航
select solve_xt       # SHELXT
```

回传（节选自真实运行）：

- `message`：`SHELXT: R1=0.230 … (2 atoms + … Q peaks, sg=I23 (#197))`
- `result.messages` 里的双手对照与择手记录：
  - `[shelxt] hand table: A R1=0.247 Im-3 | B R1=0.23 I23 Flack=0.49 …`
  - `[shelxt] selected hand B as HNO3_auto.res (hand=auto, auto rule: lower R1 (0.23)); both hands kept as HNO3_auto_a.res / HNO3_auto_b.res; override with inputs.hand='a'|'b' if chemistry review prefers the other`

**决策点（这是你的活）**：本例两手化学式不同（A 与 B 的模型组成不一样），R1 择手只是程序默认值。复核手段：`select structure_focus/structure_extend` 对照两手模型哪个化学上讲得通；不服就用 `solve_xt {inputs:{hand:"a"}}` 重收。

## 3. 数据体检 + 求解交叉验证

```
select collect
select analysis
select hkl_health     # → Reflections: 15184; observed=100%; meanF=…
select solve_xs       # SHELXS 直接法交叉验证
```

`hkl_health`：15184 反射、100% observed——数据本身可靠，后续 R1 高就只能从模型/无序找原因。
`solve_xs`：2 个非 Q 原子 + 60 个 Q 峰、`LATT -2`。两个独立方法都给出同一量级的模型 → 进入分析循环。

## 4. 分析循环（每轮都是 数据→判断）

```
select structure_overview          # HM 空间群/对称操作/不对称单元标注
select structure_focus {inputs:{atom:"<原子名>"}}   # 配位球 + Q 峰规则解释（verdict 通道）
select structure_extend {inputs:{atom:"..."}}       # 完整化学片段 + 环识别
select mark_fragment {inputs:{id:"...", status:"accepted"|"suspected", evidence:"..."}}
```

Q 峰指认按 `verdict.qpeakHints` 的距离/元素建议结合化学判断；每认定一个片段就 `mark_fragment` 落账本（断线后仍在）。

## 5. 收尾

```
select report → select report_summary          # 汇总页
select project → select task_finish {inputs:{notes:"...", status:"converged"}}
crystal_workspace {action:"finalize", label:"hno3-v1"}   # 交付归档到 .crystal/output/
```

`task_finish` 后工作区 README 的进度区自动变为 `HNO3_auto: status=converged, notes✓`；产物归档进 `output/task_finish-*`。新窗口接手时按 [skills/resume-session.md](../skills/resume-session.md) 三步恢复。

---

### 对照案例：领域分析（cu-btb-chem47.res）

不求解、只做分析时同样成立：`samples/cu-btb-chem47.res` 上 `structure_summary` 报 `Im-3 (#204)`；`structure_focus {atom:"CU1A"}` 给出桨轮状 Cu2 簇证据（CU2A @ 2.65Å）；`structure_extend {atom:"C007", inputs:{bondKind:"covalent"}}` 识别出苯环（CSoM≈0.0117）。完整字段解读见 wiki [04_structure_analysis.md](../docs/wiki/04_structure_analysis.md)。
