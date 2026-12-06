/**
 * 用户层模型路由与 bundle 层的对账计划（C 方案，实施单
 * docs/1206/features/provider-route-sync.md）。
 *
 * 动机：激活流程与模型设置页保存经 settings mutate 把 `llm-pi-ai` 行的整行
 * 配置快照进用户 profile patch；用户 patch 中同 id 的行整行替换 bundle 层
 * 的配置，不做深合并。升级前激活过的安装，用户层里留的是旧快照（例如缺
 * `defaultInput`），bundle 对这条路由的后续修改到不了这些安装。
 *
 * 本模块只计算改写，不落盘：bundle 层声明的提供方条目整条跟随 bundle，
 * 用户层仅保留自有的 `models` 列表；用户条目里 bundle 未声明的字段丢弃；
 * 用户自建的提供方（bundle 未声明）不在对账范围。
 * @module
 */
import { isDeepStrictEqual } from 'node:util'

/** 行配置的原始形态（patch YAML 与 settings mutate 共用的自由结构）。 */
type RawConfig = Record<string, unknown>

/** 值是映射对象；数组与 null 不算（providers 的语义是名字到条目的映射）。 */
export function isRecord(value: unknown): value is RawConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 计算用户层 `providers` 对齐到 bundle 层所需的改写。
 * @param override - 用户 profile patch 中该行的 config。
 * @param inherited - bundle 层为该行组合出的 config。
 * @returns 需要写回的提供方条目片段（键为提供方名，只含 bundle 声明且与
 *   用户条目有差异的条目）；两侧无需改写时返回 undefined，调用方不产生
 *   任何写入。
 */
export function planProviderRouteSync(
  override: RawConfig,
  inherited: RawConfig,
): Record<string, RawConfig> | undefined {
  if (!isRecord(override.providers) || !isRecord(inherited.providers)) return undefined
  const patch: Record<string, RawConfig> = {}
  for (const [name, bundleEntry] of Object.entries(inherited.providers)) {
    if (!isRecord(bundleEntry)) continue
    const userEntry = override.providers[name]
    // 用户层没有这条路由时整条交给 bundle，不需要写。
    if (!isRecord(userEntry)) continue
    const desired: RawConfig = { ...bundleEntry }
    // 用户层只拥有模型列表；bundle 未声明的其余字段一律丢弃。
    if (Object.hasOwn(userEntry, 'models') && userEntry.models !== undefined) desired.models = userEntry.models
    if (!isDeepStrictEqual(userEntry, desired)) patch[name] = desired
  }
  return Object.keys(patch).length > 0 ? patch : undefined
}
