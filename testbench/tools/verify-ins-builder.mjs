// verify-ins-builder.mjs —— 用真实 SHELXT/SHELXL 验证 ins-builder 生成的 .ins 可用。
//
// 单元测试只能验证"文本符合约定"，不能验证 SHELX 真的接受它。这个脚本把生成器接到真实程序上：
//   node testbench/tools/verify-ins-builder.mjs [--shelx-dir <dir>] [--keep]
// 步骤：用生成器为一组已知答案写 .ins → 跑 SHELXT → 检查解出的原子与真值一致 → 跑 SHELXL 看 R1。
// 目前覆盖：合成 P-1（带 truth.json，始终可跑）。若设置了 SXRD_PBA_SOURCE / 已用 import-real-data.sh
// 导入外部数据，会额外对 ~/.sxrd-bench/external/ 下**带 case.json 的目录**逐个跑（见下）。
// 未发表数据不入库：案例参数放在 `<external>/<case>/case.json`，由使用者自己提供。
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildIns } from '../../src/olex2/ins-builder.ts'
import { loadSpaceGroups, findSpaceGroup } from '../../src/olex2/symm.ts'
import { parseShelxAtoms, matchModelToTruth } from '../lib/truth.js'
import { REPO_ROOT, DEFAULT_SHELX_DIR, EXTERNAL_DATA_DIR } from '../lib/paths.js'

const argv = process.argv.slice(2)
const argOf = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d }
const shelxDir = argOf('shelx-dir', DEFAULT_SHELX_DIR)
const keep = argv.includes('--keep')
const groups = loadSpaceGroups(join(REPO_ROOT, 'samples', 'symmlib.xld'))
const sg = (n) => { const g = findSpaceGroup(groups, n); if (!g) throw new Error(`no space group ${n}`); return g }

const CASES = []
{
  const truthFile = join(REPO_ROOT, 'testbench', 'scenarios', 'synthetic-p1', 'data', 'truth.json')
  const hkl = join(REPO_ROOT, 'testbench', 'scenarios', 'synthetic-p1', 'data', 'SYNTH_A.hkl')
  const truth = JSON.parse(readFileSync(truthFile, 'utf8'))
  CASES.push({
    name: 'synthetic-p1',
    hkl,
    ins: buildIns({
      title: 'SYNTH_A', wavelength: truth.wavelength, cell: [truth.cell.a, truth.cell.b, truth.cell.c, truth.cell.alpha, truth.cell.beta, truth.cell.gamma],
      spaceGroup: sg('P-1'), formula: [['C', 7], ['H', 5], ['Br', 1], ['O', 2]], Z: 2, temperature: 173,
    }).text,
    expect: { truth, minMatched: 10 },
  })
}
// 外部案例：<external>/<case>/case.json 形如
//   { "spaceGroup": "Pm-3m", "hkl": "data.hkl", "formula": [["C",3],["N",3]], "Z": 1,
//     "cell": [5.183,5.183,5.183,90,90,90], "wavelength": 0.71073, "temperature": 173,
//     "minMatched": 1 }
// 没有 case.json 的目录直接跳过——未发表数据的参数不写进仓库。
if (existsSync(EXTERNAL_DATA_DIR)) {
  for (const name of readdirSync(EXTERNAL_DATA_DIR)) {
    const dir = join(EXTERNAL_DATA_DIR, name)
    const cfgFile = join(dir, 'case.json')
    if (!existsSync(cfgFile)) continue
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'))
    const hklPath = join(dir, cfg.hkl)
    if (!existsSync(hklPath)) { console.log(`skip ${name}（case.json 指向的 .hkl 不存在）`); continue }
    CASES.push({
      name, hkl: hklPath,
      ins: buildIns({
        title: cfg.hkl.replace(/\.hkl$/, ''), wavelength: cfg.wavelength ?? 0.71073,
        cell: cfg.cell, spaceGroup: sg(cfg.spaceGroup), formula: cfg.formula, Z: cfg.Z,
        temperature: cfg.temperature ?? 173,
      }).text,
      expect: { minMatched: cfg.minMatched ?? 1 },
    })
  }
} else {
  console.log('（无外部数据根，只跑合成 P-1 案例）')
}

const run = (exe, base, cwd) => spawnSync(join(shelxDir, exe), [base], { cwd, encoding: 'latin1', timeout: 300000 })
let failures = 0
for (const c of CASES) {
  const dir = mkdtempSync(join(tmpdir(), 'sxrd-verify-'))
  const base = 'PROBE'
  writeFileSync(join(dir, `${base}.ins`), c.ins, 'latin1')
  writeFileSync(join(dir, `${base}.hkl`), readFileSync(c.hkl))
  const xt = run('shelxt.exe', base, dir)
  const lxt = existsSync(join(dir, `${base}.lxt`)) ? readFileSync(join(dir, `${base}.lxt`), 'latin1') : ''
  const best = /^\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+).*?\s(\S+_a)\s+(\S+)/m.exec(lxt)
  let line = `— ${c.name}: SHELXT exit=${xt.status}`
  let ok = xt.status === 0
  const resFile = join(dir, `${base}_a.res`)
  if (existsSync(resFile)) {
    const atoms = parseShelxAtoms(readFileSync(resFile, 'latin1'))
    line += `，解出 ${atoms.filter((a) => !a.isQ).length} 个原子`
    if (c.expect?.truth) {
      const m = matchModelToTruth(c.expect.truth, atoms.filter((a) => !a.isQ))
      line += `，对上真值 ${m.matched.length}/${c.expect.minMatched}，rmsd ${m.rmsd?.toFixed(3)} Å`
      ok = ok && m.matched.length >= c.expect.minMatched && m.elementErrors.length === 0
    }
    // 再精修一次看 R1（SHELXL 读 .ins；把 SHELXT 的 .res 复制成 .ins）
    writeFileSync(join(dir, `${base}_a.ins`), readFileSync(resFile))
    const xl = run('shelxl.exe', `${base}_a`, dir)
    const lst = existsSync(join(dir, `${base}_a.lst`)) ? readFileSync(join(dir, `${base}_a.lst`), 'latin1') : ''
    const r1 = /R1 = (0\.\d+) for \d+ Fo/.exec(lst)?.[1]
    line += `，SHELXL R1=${r1 ?? '?'}`
    ok = ok && xl.status === 0 && r1 != null && Number(r1) < 0.20
  } else {
    line += '，没有 _a.res'
    ok = false
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} ${line}`)
  if (!ok) { failures++; if (keep) console.log(`     现场保留：${dir}`) }
  if (!ok || !keep) rmSync(dir, { recursive: true, force: true })
}
process.exit(failures ? 1 : 0)
