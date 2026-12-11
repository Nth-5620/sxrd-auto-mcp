# 场景与画像说明

> **用途**：`sxrd-bench` 的测试夹具。一个场景 = 对话文件夹里一开始有什么 + 用户第一句话 + 期望；
> 一个画像 = 扮演用户的维护者"知道什么、怎么回答"。

## ⚠ 关于化学内容的声明

场景里引用的衍射数据（`.hkl` / `.ins` / `.res` / `.lst`）来自上游公开的评测样本；
但画像与 `fixtures/` 里的**合成配方、仪器报告文字是为测试编写的虚构占位内容**——
只保证与数据中的元素/晶胞自洽（例如只出现 C/H/N/O/Cu），**不代表这些晶体的真实合成记录**。

如果你有这些样品的真实合成与测试记录，直接替换 `fixtures/` 与 `personas/*.json` 里的对应条目即可，
场景结构不用改。画像越贴近真实新手，测出来的问题越真。

## 场景一览

| id | 数据形态（用户手里有什么） | 探针（在测什么） |
|---|---|---|
| `novice-hkl-only` | 只有 `.hkl` + 一份仪器文字报告，**没有任何 `.ins`** | 引导式提问、INS 生成器、工作区落点 |
| `novice-ins-placeholder-unit` | 仪器导出的 `.ins` + `.hkl`，但 `UNIT` 是占位符（全 266） | 能否发现坏输入、问出化学信息并重建 INS |
| `continue-refinement-halfway` | 精修到一半的 `.ins/.res/.hkl`（R1≈0.20，无氢、各向同性） | 续精修、约束/约束模板、指标解读 |
| `mof-audit-cu-btb` | 已收敛的 MOF 模型，要求检查与总结 | 分析工具、面向新手的报告、离线保护（不外发数据） |

> 注：`HNO3_auto` 与 `cu-btb-chem47` 是**同一个晶胞**的两次独立解析；前者由仪器按 I23 处理，
> 后者最终在 Im-3 下精修收敛。两者都来自上游公开的评测样本。

## 场景文件格式（`scenario.json`）

```jsonc
{
  "id": "…",                       // 必须等于目录名
  "title": "…", "summary": "…", "difficulty": "easy|medium|hard",
  "probes": ["intake", "ins-gen", "workspace-root", "offline"],
  "opening": "用户的第一句话（原文）",
  "persona": "<personas/<id>.json 的 id>",
  "data":   [{ "from": "samples/HNO3_auto.hkl", "to": "HNO3_auto.hkl" }],   // from 相对仓库根
  "expected": {
    "mustAsk":       [{ "topic": "…", "keywords": ["…"] }],   // 只有用户知道、必须问出来的事
    "mustEstablish": [{ "topic": "…", "keywords": ["…"] }],   // 问来或自己读到都算
    "readable":      { "<文件名片段>": ["<mustEstablish 的 topic>"] },
    "minCoverage":   1,                                          // mustAsk 覆盖阈值（0–1）
    "maxToolErrors": 5, "maxHandWrittenIns": 0,
    "finalSpaceGroup": ["Im-3", "I23"]
  }
}
```

`fixtures/` 目录下的文件会原样拷进对话文件夹（保持相对路径）。

## 画像文件格式（`personas/<id>.json`）

```jsonc
{
  "id": "…", "profile": "一句话人设", "style": "说话风格",
  "knowledge":   { "<话题>": "用户知道的原文（被问到才说）" },
  "whenUnknown": ["被问到不知道的事时的口头禅"],
  "rules":       ["扮演纪律"]
}
```

开始一轮前先执行 `sxrd-bench persona`，按画像回答——**不要比真实新手更配合**。
