# 05 · 领域分析（数据与建模）：hkl_health / structure_panel / 标注账本 / ins_decision / ins_edit

> 位于 `analysis` 子菜单。带「账本」的项需要**活动任务**（先 `project_new` 或 `task_switch`，见 [06_projects.md](06_projects.md)），否则返回领域错误 `No current task — run project_new or task_switch first`。

## 1. hkl_health — 衍射数据体检

```
select {option:"hkl_health"}      # 前置 .hkl（suggest）；无参数
```

解析原始 `.hkl`（兼容 `.hklf/.shex`），返回 `message:"Reflections: 15184; observed=100%; meanF=362.3; F range 0.0–40878.3; strongest reflection (max |F|): hkl=(0,6,0) F=40878.3"` 与：

```json
"result.health": { "n":15184, "observedRatio":1.0, "meanF":362.3, "minF":0.0, "maxF":40878.3,
                   "maxIndex":{"h":0,"k":6,"l":0,"F":40878.3,"sigma":…} }
```

`maxIndex` = |F| 最大的反射（"最强反射"），不是任何"索引上限"。用途：确认数据非空/完整度基线，供精修后对比。

## 2. structure_panel — 统计面板（账本视图）

```
select {option:"structure_panel"}      # 前置 .res + 活动任务
```

- `message` = 面板全文，形如：

```
=== Structure: sg=I23 (#197, cubic)  a=26.74 b=26.74 c=26.74 α=90.0 β=90.0 γ=90.0 (19128Å³) ===
Atoms (asymmetric unit): 31 (Q peak: 0)  Bonds (asymmetric unit): 36
Status summary: accepted=2, probable=0, suspected=1, pending=0, rejected=0, unknown=0
Accepted:
  · focus:CU1A (focus) — Cu2 paddlewheel …
Coverage by accepted atoms: 12/31 = 39%
Suspected / probable / pending (evidence; AI confirm or override): …
Disorder: … / (none flagged)
```

- `result.panel` 同文；`result.ledger` 为完整账本对象。
- 面板头即周期性摘要（HM 空间群 + 全角度）；**原子/键计数是不对称单元口径**。
- 未做任何 mark 时是空账本口径（Coverage 0%，Accepted 区提示先做 focus/extend 再标注）。

## 3. 标注账本：mark_fragment / view_ledger / reset_ledger

账本用途：把**你**对片段/焦点的采信决定持久化（程序建议 + 你的决策分层，见下），后续 `structure_panel`/复查直接读账本，覆盖率（被采信原子/总原子）自动重算。

### 3.1 mark_fragment — 标注（落盘）

```
select {option:"mark_fragment", inputs:{
  id:"focus:CU1A",                 // 必填：条目 id（已存在则改写其决策）
  status:"accepted",               // 必填：accepted | probable | suspected | rejected | pending | unknown
  label:"Cu2 paddlewheel",         // 可选：短标签
  atoms:"CU1A CU2A O1 O2 O7 O8",   // 可选：该条覆盖的原子 id（空格分隔字符串）
  evidence:"Cu–Cu 2.65Å paddlewheel; 4 carboxylate bridges match BTB linker"  // 可选：决策依据
}}
```

返回 `message:"Marked focus:CU1A as accepted (task t1); ledger has 3 entries"` + `result.ledger`（全文）+ `result.metrics.coverage`。
存储：任务目录 `annotation-ledger.json`（[06](06_projects.md) §2）。同 id 再标即覆盖决策与依据。

### 3.2 view_ledger / reset_ledger

- `view_ledger`：返回全部条目（`message` 为 `id [decision] label` 行）+ `result.ledger`。
- `reset_ledger`：清空当前任务账本。

## 4. ins_decision — INS 指令决策编译

```
select {option:"ins_decision", inputs:{kind:"addRestraint", def:"DFIX", atoms:"C7 O3", value:2.7}}
```

把结构化决策编译成合法 SHELX 指令片段。参数按 `kind` 分派（`atoms` 一律是**空格分隔字符串**）：

| kind | 用到的参数 | 语义 |
|---|---|---|
| `addRestraint` | `def`(必填)、`atoms`(必填,≥2)、`value` | def ∈ DFIX SADI SIMU ISOR DELU RIGU FLAT DANG EADP EXYZ SAME CHIV NCSY；value=目标值（如键长） |
| `setWeight` | `value`(a)、`def`(b) | WGHT a b |
| `plan` | `value`(n) | PLAN n |
| `hfix` | `value`(默认 43)、`atoms` | value ∈ 1,2,3,4,5,6,8,43,137 |
| `setPart` | `value`(part 号)、`def`(占率 sof) | PART n sof |
| `aniso` | `atoms`（`"all"` 或单个原子名） | ANIS |
| `omit` | `value`(h)、`def`(k)；**l 取与 k 相同值**（现实现如此，需要不同 l 时暂不可表达） | OMIT h k l |
| `size` | `value`(a)、`def`(b)、`atoms`(c，**数字字符串**) | SIZE a b c |
| `temp` | `value` | TEMP 值 |
| `list` / `more` | `value`(n) | LIST/MORE n |
| `bloc` | `atoms` | BLOC 原子 |
| `ride` | `atoms`(主体原子)、`def`(随动原子) | RIDE a b |

返回 `message`（前 3 行 INS 片段）+ `result.ins`（完整生成文本）。决策非法（未知 kind/越白名单/原子数不足）→ 领域错误并列出支持的 kind。

**⚠️ 重要边界**：`result.ins` 是**生成给你审阅的文本**，当前实现**不写回 .ins 文件**——它不会影响后续 refine。需要落地的决策要么经外部流程写入，要么等持久化能力补齐（现状见 [07_interpretation.md](07_interpretation.md) §4）。

## 5. ins_edit — SHELX 指令增删查

```
select {option:"ins_edit", inputs:{op:"list"}}
select {option:"ins_edit", inputs:{op:"add", name:"SIMU", args:"0.05 2.2 C7 C8 N2 O3"}}
select {option:"ins_edit", inputs:{op:"del",  name:"SIMU"}}
```

- `op:"list"`（缺省）：`message:"INS instructions (n): DFIX[ … ] SIMU[ … ]"` + `result.insList`（全部指令及参数）。**反映的是磁盘上当前模型**，真实可靠。
- `op:"add"`：name 必须在指令白名单内（未知指令报错）；`args` 空格分隔字符串。
- `op:"del"`：按名删除。
- **⚠️ 同 §4：add/del 只作用于内存模型并返回确认消息，不写回文件。** 以 `list` 的回读为准判断模型真实状态。
