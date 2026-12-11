// verify-roundtrip.mjs —— 用真实 SHELXL 验证 .res → parseIns → generateIns 的重写不破坏模型。
//
// 背景（2026-12-11）：generateIns 曾把波长写成 CELL 1、原子类型写成元素符号、多个 SYMM 拼一行、
// 重复 SYMM 只留最后一条。这四条任何一条都会让 SHELXL 拒绝整份文件——而单元测试当时全绿，
// 因为没有一条测试真的把生成结果喂给 SHELX。这个脚本补上那一环。
//
// 用法：node --experimental-strip-types testbench/tools/verify-roundtrip.mjs [--keep]
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseIns, generateIns } from '../../src/olex2/ins.ts'
import { REPO_ROOT, DEFAULT_SHELX_DIR, EXTERNAL_DATA_DIR } from '../lib/paths.js'

const keep = process.argv.includes('--keep')

/** 待测样本：仓库自带 + 外部导入的真实模型 */
const CASES = [
  { name: 'synthetic-p1', res: join(REPO_ROOT, 'testbench', 'scenarios', 'synthetic-p1', 'data', 'truth.json') },
]
// 从外部数据根取真实 .res：任何子目录里同名的 .res + .hkl 都拿来测。
// 目录名与数据不入库，脚本只按存在性发现（导入方式见 import-real-data.sh）。
if (existsSync(EXTERNAL_DATA_DIR)) {
  for (const sub of readdirSync(EXTERNAL_DATA_DIR)) {
    const dir = join(EXTERNAL_DATA_DIR, sub)
    let files
    try { files = readdirSync(dir) } catch { continue }
    const resFiles = files.filter((f) => f.endsWith('.res'))
    for (const res of resFiles) {
      const stem = res.replace(/\.res$/, '')
      const hkl = files.find((f) => f === `${stem}.hkl`)
      if (hkl) CASES.push({ name: `${sub}/${res}`, res: join(dir, res), hkl: join(dir, hkl) })
    }
  }
}
// 合成场景没有 .res：用 ins-builder 生成一份再让 SHELXT 解
const syn = CASES[0]
syn.hkl = join(REPO_ROOT, 'testbench', 'scenarios', 'synthetic-p1', 'data', 'SYNTH_A.hkl')
delete syn.res

const shelx = (exe, base, cwd) => spawnSync(join(DEFAULT_SHELX_DIR, exe), [base], { cwd, encoding: 'latin1', timeout: 300000 })

let failures = 0
for (const c of CASES) {
  const dir = mkdtempSync(join(tmpdir(), 'sxrd-rt-'))
  const base = 'RT' // 输出基名固定：.ins/.hkl 必须同名
  let resText
  if (c.res) {
    resText = readFileSync(c.res, 'latin1')
    copyFileSync(c.hkl, join(dir, base + '.hkl'))
  } else {
    // 生成初始 .ins（ins-builder → 真 SHELXT → .res）
    const { buildIns } = await import('../../src/olex2/ins-builder.ts')
    const { loadSpaceGroups, findSpaceGroup } = await import('../../src/olex2/symm.ts')
    const truth = JSON.parse(readFileSync(join(REPO_ROOT, 'testbench', 'scenarios', 'synthetic-p1', 'data', 'truth.json'), 'utf8'))
    const sg = findSpaceGroup(loadSpaceGroups(join(REPO_ROOT, 'samples', 'symmlib.xld')), 'P-1')
    const ins = buildIns({
      title: c.name, wavelength: 0.71073,
      cell: [truth.cell.a, truth.cell.b, truth.cell.c, truth.cell.alpha, truth.cell.beta, truth.cell.gamma],
      spaceGroup: sg, formula: [['C', 7], ['H', 5], ['Br', 1], ['O', 2]], Z: 2, temperature: 173,
    }).text
    writeFileSync(join(dir, `${base}.ins`), ins, 'latin1')
    copyFileSync(c.hkl, join(dir, `${base}.hkl`))
    shelx('shelxt.exe', base, dir)
    const cand = join(dir, `${base}_a.res`)
    if (!existsSync(cand)) { console.log(`SKIP ${c.name}: SHELXT 没有产出 .res`); rmSync(dir, { recursive: true, force: true }); continue }
    resText = readFileSync(cand, 'latin1')
    // _a.hkl 与 _a.res 配套
    copyFileSync(join(dir, `${base}_a.hkl`), join(dir, 'RT.hkl'))
  }

  const { model, warnings } = parseIns(resText)
  const regenerated = generateIns(model)
  writeFileSync(join(dir, 'RT.ins'), regenerated, 'latin1')
  // RT.hkl 已在上面按样本类型放好：.ins/.hkl 必须同名，否则 SHELXL 报 CANNOT OPEN FILE
  const xl = shelx('shelxl.exe', 'RT', dir)
  const lst = existsSync(join(dir, 'RT.lst')) ? readFileSync(join(dir, 'RT.lst'), 'latin1') : ''
  const r1 = /R1 = (0\.\d+) for \d+ Fo/.exec(lst)?.[1]
  // SHELXL 拒绝整份文件的信号
  const fatal = /ATOM NAMES NOT ALLOWED|MISPLACED SYMM INSTRUCTION|Bad or missing UNIT|CELL.*\*\*|\*\*[^*\n]*(NOT ALLOWED|MISPLACED)[^*\n]*\*\*/.exec(lst)
  // round-trip 保真度：SYMM 行数与原子数
  const symmIn = (resText.match(/^SYMM/gmi) ?? []).length
  const symmOut = (regenerated.match(/^SYMM/gmi) ?? []).length
  const atomsIn = model.atoms.filter((a) => !a.isQpeak).length
  const ok = !fatal && xl.status === 0 && symmIn === symmOut && atomsIn > 0
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${c.name}: SHELXL exit=${xl.status}，R1=${r1 ?? 'n/a'}，SYMM ${symmIn}→${symmOut}，非氢原子 ${atomsIn}${warnings.length ? `，解析警告 ${warnings.length}` : ''}${fatal ? `，拒绝原因：${fatal[0].trim()}` : ''}`)
  if (!ok) { failures++; if (keep) console.log(`     现场保留：${dir}`) }
  if (!ok || !keep) rmSync(dir, { recursive: true, force: true })
}
process.exit(failures ? 1 : 0)
