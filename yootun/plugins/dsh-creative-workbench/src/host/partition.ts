/**
 * 员工分区与受控路径（实施单 §3.6）：每个员工在 stateDir 下拥有独立子根，
 * 子目录段由稳定 employeeId 的 sha256 派生（防碰撞、不泄露原文、不使用可改
 * 账号或显示名）；原图/缩略图路径只由内部 assetId 与白名单扩展名构造，任何
 * 外部值先过格式校验再进入路径拼接，拒绝越界。缺省根为
 * `~/.dofe/dsh-yootun-creative-workbench/`，允许环境变量覆盖（测试与桌面安装
 * 注入），生产与测试根由此分开。
 * @module
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { CreativeStoreError } from './errors.ts'
import { parseAssetId } from './ids.ts'

/** stateDir 环境覆盖变量名（绝对路径；沿用既有工作台的 env 覆盖习惯）。 */
export const CREATIVE_STATE_DIR_ENV = 'YOOTUN_CREATIVE_WORKBENCH_STATE_DIR'

/** 缺省 stateDir 相对用户主目录的段序列。 */
export const DEFAULT_STATE_DIR_SEGMENTS: readonly string[] = ['.dofe', 'dsh-yootun-creative-workbench']

/**
 * 解析本机数据根：env 覆盖（绝对路径按原样解析）优先，缺省
 * `<homedir>/.dofe/dsh-yootun-creative-workbench`。
 * @param env - environment (test injection); defaults to `process.env`.
 * @returns the absolute state root directory.
 */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CREATIVE_STATE_DIR_ENV]
  if (override !== undefined && override !== '') return resolve(override)
  return join(homedir(), ...DEFAULT_STATE_DIR_SEGMENTS)
}

/**
 * employeeId → 稳定目录段：`emp-` + sha256 前 32 hex。确定性派生保证同一员工
 * 在同一 stateDir 下永远映射同一子根；不同原文（含朴素替换会合并的输入）
 * 不会碰撞；段内不含 employeeId 原文。空 employeeId 是装配错误，立即拒绝。
 * @param employeeId - the trusted employee id resolved by the strict access face.
 * @returns the safe path segment.
 */
export function employeeSegment(employeeId: string): string {
  if (employeeId === '') throw new CreativeStoreError('CREATIVE_STORE_INVALID', 'employee partition requires a non-empty employee id')
  return `emp-${createHash('sha256').update(employeeId, 'utf8').digest('hex').slice(0, 32)}`
}

/** 原图/缩略图允许的扩展名（V1 仅 PNG/JPEG）。 */
export const originalExtensions: readonly string[] = ['png', 'jpeg']
/** 原图/缩略图允许的扩展名联合类型。 */
export type OriginalExtension = (typeof originalExtensions)[number]

/** 一个员工子根的目录布局与受控文件路径构造。 */
export interface EmployeeRootLayout {
  /** `<stateDir>/employees/<段>/`。 */
  readonly root: string
  readonly indexFile: string
  readonly originalsDir: string
  readonly thumbsDir: string
  readonly stagingDir: string
  /** 跨进程单写者锁文件。 */
  readonly lockFile: string
  /** 原图路径；assetId 与扩展名都先过校验，非法值直接拒绝，不拼任意路径。 */
  originalPath(assetId: string, ext: OriginalExtension): string
  /** 缩略图路径；同 {@linkcode EmployeeRootLayout.originalPath} 的校验。 */
  thumbPath(assetId: string, ext: OriginalExtension): string
}

/**
 * 构造一个员工子根的布局。runId 只进索引与日志，不构造磁盘路径（作品文件键
 * 是 assetId）。
 * @param stateDir - the state root directory（生产经 Config，测试经临时根）。
 * @param employeeId - the trusted employee id.
 * @returns the layout.
 */
export function employeeRootLayout(stateDir: string, employeeId: string): EmployeeRootLayout {
  const root = join(stateDir, 'employees', employeeSegment(employeeId))
  const originalsDir = join(root, 'originals')
  const thumbsDir = join(root, 'thumbs')
  const stagingDir = join(root, 'staging')
  const checkedExtension = (ext: OriginalExtension): OriginalExtension => {
    if (!(originalExtensions as readonly string[]).includes(ext)) {
      throw new CreativeStoreError('CREATIVE_STORE_INVALID', `original extension must be one of ${originalExtensions.join('/')}`)
    }
    return ext
  }
  const fileName = (assetId: string, ext: OriginalExtension): string => `${parseAssetId(assetId)}.${checkedExtension(ext)}`
  return {
    root,
    indexFile: join(root, 'index.json'),
    lockFile: join(root, 'writer.lock'),
    originalsDir,
    thumbsDir,
    stagingDir,
    originalPath: (assetId, ext) => join(originalsDir, fileName(assetId, ext)),
    thumbPath: (assetId, ext) => join(thumbsDir, fileName(assetId, ext)),
  }
}
