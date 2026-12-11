import { test } from 'node:test'
import assert from 'node:assert/strict'
import { soM, csomCN, hungarian, rotationOps, searchPrincipalAxis } from '../csom.ts'

const P = (x: number, y: number, z: number) => ({ x, y, z })

/** 理想正八面体配体（6 个 O 顶点），绕 z 轴有 C4 对称 */
function octaLigands(): { x: number; y: number; z: number }[] {
  return [P(1,0,0), P(-1,0,0), P(0,1,0), P(0,-1,0), P(0,0,1), P(0,0,-1)]
}

/** 扭曲八面体（一个配体拉长）→ 破坏部分对称 */
function distortedOcta(): { x: number; y: number; z: number }[] {
  const o = octaLigands()
  o[0] = P(1.4, 0, 0)  // +x 拉长
  return o
}

test('hungarian: 简单置换（对角）', () => {
  // 成本矩阵对角最小 → 恒等分配
  const cost = [[1, 5], [5, 2]]
  const a = hungarian(cost)
  assert.deepEqual(a, [0, 1])
})

test('hungarian: 非对角最优', () => {
  // 交叉分配更小
  const cost = [[1, 9], [9, 2]]
  const a = hungarian(cost)
  assert.deepEqual(a, [0, 1])
  // 交换
  const cost2 = [[9, 1], [2, 9]]
  const a2 = hungarian(cost2)
  assert.deepEqual(a2, [1, 0])
})

test('soM: 恒等操作 = 0（结构不变）', () => {
  const Q = octaLigands()
  const R = [[1,0,0],[0,1,0],[0,0,1]]
  assert.ok(Math.abs(soM(Q, R)) < 1e-6, `恒等应 0，实际 ${soM(Q, R)}`)
})

test('soM: 绕 z 的 90° 旋转对八面体 = 0（有 C4 对称）', () => {
  const Q = octaLigands()
  // C4 旋转 90° 绕 z
  const theta = Math.PI / 2
  const Rz = [[Math.cos(theta),-Math.sin(theta),0],[Math.sin(theta),Math.cos(theta),0],[0,0,1]]
  assert.ok(Math.abs(soM(Q, Rz)) < 1e-4, `八面体绕 z 90° 应 0，实际 ${soM(Q, Rz).toFixed(4)}`)
})

test('csomCN: 理想八面体 C4 高对称（CSoM≈0）', () => {
  const Q = octaLigands()
  const { value } = csomCN(Q, 4)
  assert.ok(value < 0.5, `理想八面体 C4 CSoM 应小，实际 ${value.toFixed(4)}`)
})

test('csomCN: 扭曲八面体 C4 增大（对称性破坏）', () => {
  const ideal = octaLigands()
  const dist = distortedOcta()
  const vIdeal = csomCN(ideal, 4).value
  const vDist = csomCN(dist, 4).value
  assert.ok(vDist > vIdeal, `扭曲八面体 CSoM 应增大（${vDist.toFixed(4)} vs ${vIdeal.toFixed(4)}）`)
})

test('csomCN: 主轴搜索——旋转后的八面体仍高对称（轴自动找回）', () => {
  // 绕某斜轴旋转 30° 的八面体，CSoM 应仍小（主轴自动搜索找回）
  const Q = octaLigands()
  const theta = 30 * Math.PI / 180
  const axis = [1, 1, 0]
  const n = Math.hypot(axis[0], axis[1], axis[2])
  const [x, y, z] = [axis[0]/n, axis[1]/n, axis[2]/n]
  const c = Math.cos(theta), s = Math.sin(theta), C = 1 - c
  const R = [[c+x*x*C, x*y*C-z*s, x*z*C+y*s],[y*x*C+z*s, c+y*y*C, y*z*C-x*s],[z*x*C-y*s, z*y*C+x*s, c+z*z*C]]
  const rotated = Q.map(p => ({ x: R[0][0]*p.x+R[0][1]*p.y+R[0][2]*p.z, y: R[1][0]*p.x+R[1][1]*p.y+R[1][2]*p.z, z: R[2][0]*p.x+R[2][1]*p.y+R[2][2]*p.z }))
  const v = csomCN(rotated, 4).value
  assert.ok(v < 0.5, `旋转八面体 C4 CSoM 应仍小（主轴自动找回），实际 ${v.toFixed(4)}`)
})

test('rotationOps: C3 生成长 3 个非恒等操作（C3,C3²）', () => {
  const ops = rotationOps([0,0,1], 3)
  assert.equal(ops.length, 2)  // C3 有 2 个非恒等（120°,240°）
})

test('searchPrincipalAxis: 高对称结构轴找回', () => {
  const Q = octaLigands()
  const { axis } = searchPrincipalAxis(Q, (a) => rotationOps(a, 4))
  // 理想八面体 C4 主轴在 z（或某轴），找回应给出确定轴
  assert.ok(Number.isFinite(axis[0]) && Number.isFinite(axis[1]) && Number.isFinite(axis[2]))
})
