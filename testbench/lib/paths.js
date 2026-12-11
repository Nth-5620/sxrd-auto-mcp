/**
 * paths.js —— 测试台的路径约定（集中管理，便于整体迁移）。
 *
 * 两类位置刻意分开：
 *   - 仓库内（testbench/）：测试台的**代码与夹具**，必须入库；
 *   - 仓库外（~/.sxrd-bench/）：测试台的**运行数据**（runs/、secrets.env、current.json），
 *     绝不入库——里面有模型密钥、会话转录和用户数据副本。
 */
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

/** testbench/ 本身 */
export const TESTBENCH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** 被测 MCP 的仓库根（package.json 所在；WSL 下形如 /mnt/d/SxrdAuto-MCP） */
export const REPO_ROOT = resolve(TESTBENCH_DIR, '..')
/** 被测 MCP 入口（npm run build 的产物） */
export const MCP_SERVER_ENTRY = join(REPO_ROOT, 'dist', 'server.js')
/** 仓库自带的 SHELX 二进制目录（Windows 版；WSL 经 interop 可直接运行，Linux/Win 原生亦可） */
export const DEFAULT_SHELX_DIR = join(REPO_ROOT, 'bin')
/** Agent Skills 源目录（随 MCP 安装进 harness 的技能包；见 testbench/README.md） */
export const SKILLS_SRC_DIR = join(REPO_ROOT, 'agent-skills')

/** 测试台运行数据根；可用环境变量 SXRD_BENCH_HOME 覆盖（CI/多套环境隔离） */
export const BENCH_HOME = process.env.SXRD_BENCH_HOME || join(homedir(), '.sxrd-bench')
export const RUNS_DIR = join(BENCH_HOME, 'runs')
/** "当前运行"指针：say/status/finish 不带 --run 时作用于此 */
export const CURRENT_FILE = join(BENCH_HOME, 'current.json')
/** 模型凭据文件（KEY=VALUE；由用户手工填写，权限 600，绝不入库） */
export const SECRETS_FILE = join(BENCH_HOME, 'secrets.env')
/** 测试台自身的默认设置（harness、模型、技能作用域……） */
export const SETTINGS_FILE = join(BENCH_HOME, 'settings.json')
/**
 * 被测 MCP 的**隔离部署目录**。每次建运行都把仓库里的"发行内容"同步到这里，harness 只看得到这里：
 * MCP 注册里的 server 路径对 agent 可见，agent 会顺着路径去参观那个目录——不能让它顺着路径
 * 走进开发仓库（真实工作区 + 测试台的画像/场景/检查项）。详见 lib/deploy.js。
 */
export const MCP_DEPLOY_DIR = join(BENCH_HOME, 'mcp')
/**
 * **外部数据根**：用户自己的真实项目数据（未发表，不入库）经 `sxrd-bench import` 复制到这里。
 * 场景用 `${external}/<name>/<相对路径>` 引用；对话文件夹里只会出现 data[] 点名要的文件。
 * 注意与对话文件夹隔离：这里的目录可能含有"答案"（用户笔记、历史 .res），不能整目录拷给 agent。
 */
export const EXTERNAL_DATA_DIR = join(BENCH_HOME, 'external')
