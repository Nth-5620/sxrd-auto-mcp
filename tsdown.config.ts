import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  target: 'node22',
  outDir: 'dist',
  outExtensions: () => ({ js: '.js' }),
  dts: false,
  sourcemap: true,
  // shebang 写在 src/server.ts 首行，rolldown 会自动保留，无需 banner
  // MCP SDK 是正式运行时依赖：不打包，由 node_modules 正常解析
  deps: {
    neverBundle: ['@modelcontextprotocol/server', '@modelcontextprotocol/node'],
  },
})
