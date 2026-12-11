/**
 * OLEX2 领域核心（TS 重写子集）—— 从 xlib 源码移植的 headless 晶体学内核。
 *
 * 本模块是「破解 OLEX2 内核 → 重构为 headless 纯 TS 库」的核心产物。
 * 选取 xlib 里最有价值且无 GUI/C++ 依赖的域逻辑进行 TS 重写，供插件
 * 的「感知层 + 调用治理层」直接调用，取代脆弱的 AI Bridge GUI 驱动。
 *
 * 模块：
 *   - elements.ts  元素周期表（从 ptablex.dat 移植）
 *   - ins.ts       INS 对象模型 + 解析（从 xlib/ins.cpp ParseContext 移植）
 *   - insgen.ts    INS 生成器（决策对象 → 合法 INS，格栅约束）
 *   - geometry.ts  3D 几何/对称/键长/最近邻（从 lattice/unitcell/symmparser 移植）
 *   - menu.ts      OLEX2 操作层菜单状态机（MultiWFN 式逐级选项）
 *
 * 关键：精修/求解（SHELXL/SHELXT）不重写，通过命令行调用 D:/OLEX2/shelxl.exe。
 */

export * from './elements.ts'
export * from './ins.ts'
export * from './insgen.ts'
export * from './geometry.ts'
export * from './menu.ts'
export * from './checkcif.ts'
export * from './symm.ts'
export * from './structure.ts'
export * from './sym-environment.ts'
export * from './extend.ts'
export * from './reliability.ts'
export * from './template-library.ts'
export * from './substituent.ts'
export * from './annotation.ts'
export * from './project.ts'
export * from './projectStore.ts'
