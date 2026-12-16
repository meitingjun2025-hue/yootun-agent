/**
 * MCP canonical 载荷的只读判型工具；判型失败一律按结构不可信处理。
 * @module
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/**
 * 判断一个 JSON 值是否是普通 JSON 对象。
 * @param value - MCP canonical 载荷中的节点；读取可能缺席的成员时为 undefined。
 * @returns 该节点可作为键到 JSON 值的记录读取时为 true。
 */
export function isJsonObject(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
