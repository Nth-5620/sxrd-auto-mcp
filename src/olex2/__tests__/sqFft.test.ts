import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fft1d, atomicScatter, invertMetric, recipSq, structureFactors, fft3dFromComplex, type FftAtom } from '../sqFft.ts'

test('fft1d: roundtrip 可逆（误差 ≈ 0）', () => {
  const n = 32
  const x = Array.from({ length: n }, (_, i) => [Math.cos(2 * Math.PI * 3 * i / n), 0] as [number, number])
  const f = fft1d(x, false)
  const back = fft1d(f, true)
  let err = 0
  for (let i = 0; i < n; i++) err += Math.abs(back[i][0] - Math.cos(2 * Math.PI * 3 * i / n))
  assert.ok(err < 1e-6, `roundtrip 误差应≈0，实际 ${err}`)
})

test('fft1d: delta 冲激 → 全平频谱', () => {
  const f = fft1d([[1, 0], [0, 0], [0, 0], [0, 0]])
  assert.ok(f.every((c) => Math.abs(c[0] - 1) < 1e-9), 'delta FFT 应全为 1')
})

test('atomicScatter: s=0 时 f0 ≈ 原子序数', () => {
  assert.ok(Math.abs(atomicScatter('C', 0) - 6) < 0.3, 'C 应为 6')
  assert.ok(Math.abs(atomicScatter('O', 0) - 8) < 0.3, 'O 应为 8')
  assert.ok(Math.abs(atomicScatter('Cu', 0) - 29) < 1.0, 'Cu 应为 29')
  assert.ok(Math.abs(atomicScatter('H', 0) - 1) < 0.3, 'H 应为 1')
})

test('recipSq: 正交晶胞 |S|² = h²/a² + k²/b² + l²/c²', () => {
  const inv = invertMetric({ mr1: 100, mr2: 0, mr3: 0, mr5: 100, mr6: 0, mr9: 100 })
  assert.ok(Math.abs(recipSq(1, 0, 0, inv) - 0.01) < 1e-9, 'h=1 → 0.01')
  assert.ok(Math.abs(recipSq(0, 2, 0, inv) - 0.04) < 1e-9, 'k=2 → 0.04')
})

test('structureFactors: 相位约定自洽（原子位置 → 正空间峰值在同处）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const atoms = [{ element: 'C', x: 0.25, y: 0, z: 0, uiso: 0.02, occ: 1 }]
  const nx = 16
  const hkl3: [number, number, number][] = []
  for (let h = -8; h <= 8; h++) hkl3.push([h, 0, 0])
  const fc = structureFactors(atoms, cell, hkl3)
  // recip 填 F_obs = f_calc（复，含相位），IFFT 一维
  const recip = new Array(nx).fill(0).map(() => [0, 0] as [number, number])
  for (const [h, k, l] of hkl3) {
    const c = fc.get(`${h} 0 0`)!
    recip[((h % nx) + nx) % nx] = [c[0], c[1]]
  }
  recip[0] = [0, 0]
  const rho = fft1d(recip, true)
  let maxI = 0, maxV = -1e9
  for (let i = 0; i < nx; i++) if (rho[i][0] > maxV) { maxV = rho[i][0]; maxI = i }
  // 峰值应在 x=0.25 → i=4
  assert.equal(maxI, 4, `峰值应落在 x=0.25(i=4)，实际 ${maxI}（分数 ${(maxI / nx).toFixed(3)}）`)
  assert.ok(maxV > 0, '峰值应为正')
})

test('structureFactors: F(000) = Σ 原子散射因子(0)·occ（晶胞总电子标度）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const atoms = [
    { element: 'C', x: 0.25, y: 0, z: 0, uiso: 0.1, occ: 1 },
    { element: 'O', x: 0.6, y: 0.1, z: 0, uiso: 0.05, occ: 1 },
  ]
  const fc = structureFactors(atoms, cell, [[0, 0, 0]])
  const f000 = fc.get('0 0 0')![0]
  // f0(0)=Z（ITC 高斯系数在 s=0 时回归原子序数）：C=6, O=8 → f000≈14（Debye-Waller 在 s=0 为 exp(0)=1）
  assert.ok(Math.abs(f000 - 14) < 0.5, `F(000) 应≈14（C6+O8），实际 ${f000.toFixed(2)}`)
})

test('fft3dFromComplex: F(000)=N → 全 cell 积分 = N（能量守恒）', () => {
  const n = 8
  const recp = new Array(n * n * n).fill(0).map(() => [0, 0] as [number, number])
  recp[0] = [1000, 0]  // F000 = 1000 电子
  const real = fft3dFromComplex(recp, n, n, n, true)
  let total = 0
  for (const c of real) total += c[0]
  assert.ok(Math.abs(total - 1000) < 1e-6, `全 cell 积分应=1000（F000 守恒），实际 ${total.toFixed(3)}`)
})

test('structureFactors: 各向异性椭球全等时 ≡ 各向同性（U 张量退化一致）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const U = 0.03
  const iso: FftAtom = { element: 'C', x: 0.25, y: 0.2, z: 0.3, uiso: U, occ: 1 }
  const aniso: FftAtom = { element: 'C', x: 0.25, y: 0.2, z: 0.3, uiso: U, occ: 1, uaniso: [U, U, U, 0, 0, 0] }
  const hkl3: [number, number, number][] = [[1, 2, 3], [0, 4, 0], [2, 1, 0]]
  const fi = structureFactors([iso], cell, hkl3)
  const fa = structureFactors([aniso], cell, hkl3)
  for (const [h, k, l] of hkl3) {
    const ci = fi.get(`${h} ${k} ${l}`)!, ca = fa.get(`${h} ${k} ${l}`)!
    assert.ok(Math.abs(Math.hypot(ci[0], ci[1]) - Math.hypot(ca[0], ca[1])) < 1e-6,
      `(${h},${k},${l}) 全等张量 |F| 应相同`)
  }
})

test('computeElectronCounts: 完美自洽(F_obs=模型自身|F_calc|)→ 电子数=0（无溶剂差异时算法应返回 0）', async () => {
  const { computeMask, applyShrinkContact, floodFillVoids } = await import('../sqAlgo.ts')
  const { computeElectronCounts, structureFactors } = await import('../sqFft.ts')
  const cell = { a: 26.744, b: 26.744, c: 26.744, alpha: 90, beta: 90, gamma: 90 }
  const N = 32
  const frame: { element: string; x: number; y: number; z: number }[] = []
  for (const xf of [0.35, 0.65]) for (let j = 2; j < N; j += 2) for (let k = 2; k < N; k += 2) frame.push({ element: 'C', x: xf, y: j / N, z: k / N })
  const fframe = frame.map(a => ({ ...a, uiso: 0.02, occ: 1 }))
  const hkl3: [number, number, number][] = []
  for (let h = -10; h <= 10; h++) for (let k = -10; k <= 10; k++) for (let l = -10; l <= 10; l++) { if (h || k || l) hkl3.push([h, k, l]) }
  const fc = structureFactors(fframe, cell, hkl3)
  const hkl: [number, number, number, number][] = hkl3.map(([h, k, l]) => { const c = fc.get(`${h} ${k} ${l}`)!; return [h, k, l, Math.hypot(c[0], c[1])] })
  const m = computeMask(frame, cell, N, 1.3)
  const s = applyShrinkContact(m, cell, 1.3)
  const f = floodFillVoids(s)
  const ec = computeElectronCounts({ ...s, data: f.data }, { cell, atoms: fframe }, hkl, { solventRadius: 1.3, shrinkRadius: 1.3 })
  assert.ok(Math.abs(ec.totalElectrons) < 1e-6, `完美自洽应=0，实际 ${ec.totalElectrons.toFixed(3)}`)
})

test('computeElectronCounts: 紧void(仅溶剂区域)→ 恢复已知溶剂电子（算法核心正确）', async () => {
  const { computeElectronCounts, structureFactors } = await import('../sqFft.ts')
  const { cellVolumeFromMetric } = await import('../sqAlgo.ts')
  const cell = { a: 30, b: 30, c: 30, alpha: 90, beta: 90, gamma: 90 }
  const N = 32, grid = 32
  const frame: { element: string; x: number; y: number; z: number }[] = []
  const xf = [0.3, 0.7]
  for (const fx of xf) for (let j = 2; j < N; j += 2) for (let k = 2; k < N; k += 2) frame.push({ element: 'C', x: fx, y: j / N, z: k / N })
  for (const fy of xf) for (let i = 2; i < N; i += 2) for (let k = 2; k < N; k += 2) frame.push({ element: 'C', x: i / N, y: fy, z: k / N })
  for (const fz of xf) for (let i = 2; i < N; i += 2) for (let j = 2; j < N; j += 2) frame.push({ element: 'C', x: i / N, y: j / N, z: fz })
  const frameAtoms = frame.map(a => ({ ...a, uiso: 0.02, occ: 1 }))
  // 溶剂：12 个 O 弥散在中心
  const solvent: { element: string; x: number; y: number; z: number }[] = []
  for (let i = 0; i < 12; i++) { const cx = 0.42 + (i % 3) * 0.08, cy = 0.42 + Math.floor(i / 3 % 3) * 0.08, cz = 0.5; solvent.push({ element: 'O', x: cx, y: cy, z: cz }) }
  const solventZ = solvent.reduce((s, a) => s + 8, 0)
  const maxH = 12
  const hkl3: [number, number, number][] = []
  for (let h = -maxH; h <= maxH; h++) for (let k = -maxH; k <= maxH; k++) for (let l = -maxH; l <= maxH; l++) { if (h || k || l) hkl3.push([h, k, l]) }
  const fcFrame = structureFactors(frameAtoms, cell, hkl3)
  const fcSolv = structureFactors(solvent.map(a => ({ ...a, uiso: 0.3, occ: 1 })), cell, hkl3)
  const hkl = hkl3.map(([h, k, l]) => { const a = fcFrame.get(`${h} ${k} ${l}`)!, b = fcSolv.get(`${h} ${k} ${l}`)!; return [h, k, l, Math.hypot(a[0] + b[0], a[1] + b[1])] as [number, number, number, number] })
  // 紧 void：仅溶剂中心球
  const mask = { nx: grid, ny: grid, nz: grid, nSolvent: 0, accessibleFraction: 0, data: new Int32Array(grid ** 3) }
  for (let i = 0; i < grid ** 3; i++) {
    const ix = Math.floor(i / (grid * grid)), iy = Math.floor((i % (grid * grid)) / grid), iz = i % grid
    const dx = ix / grid - 0.5, dy = iy / grid - 0.5, dz = iz / grid - 0.5
    if (dx * dx + dy * dy + dz * dz < 0.15 * 0.15) mask.data[i] = 2
  }
  const ec = computeElectronCounts(mask, { cell, atoms: frameAtoms }, hkl, { solventRadius: 1.3, shrinkRadius: 1.3 })
  assert.ok(Math.abs(ec.totalElectrons - solventZ) / solventZ < 0.3, `紧void应恢复≈${solventZ} 电子，实际 ${ec.totalElectrons.toFixed(1)}`)
})
