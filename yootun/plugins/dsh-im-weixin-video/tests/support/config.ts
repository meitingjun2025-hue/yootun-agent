/**
 * W1 测试共用的小型合法配置；用短提示词验证结构，不把完整部署模板复制进测试。
 * @module
 */
import type { ApprovalConfig, Config, ToolsConfig } from '../../src/config.ts'

/**
 * 创建一个合法工作流版本，供配置、工作流与工具测试共享同一个对象形状。
 * @returns 一个通过 schema 与交叉校验的 car-ad 版本。
 */
export function carAdVersion(): ToolsConfig['versions'][number] {
  return {
    id: 'car-ad',
    name: '汽车广告 15 秒版',
    steps: [
      { key: 'scene', label: '图1', hint: '场景' },
      { key: 'front', label: '图2', hint: '车头' },
      { key: 'side', label: '图3', hint: '侧面' },
      { key: 'cabin', label: '图4', hint: '座舱' },
      { key: 'rear', label: '图5', hint: '车尾' },
    ],
    promptTemplate: 'PROMPT\n保持原文\n',
    defaults: {
      duration: 15,
      resolution: '720p',
      ratio: '9:16',
      generateAudio: true,
      watermark: false,
    },
  }
}

/**
 * 创建第二个合法工作流版本，供多版本与模板选择测试使用。
 * @returns 一个通过 schema 与交叉校验的 car-ad-10s 版本。
 */
export function carAd10sVersion(): ToolsConfig['versions'][number] {
  return {
    id: 'car-ad-10s',
    name: '汽车广告 10 秒版',
    steps: [
      { key: 'front', label: '图1', hint: '前脸' },
      { key: 'side', label: '图2', hint: '正侧' },
      { key: 'rear', label: '图3', hint: '车尾' },
      { key: 'cabin', label: '图4', hint: '内饰' },
      { key: 'scene', label: '图5', hint: '场地' },
    ],
    promptTemplate: 'PROMPT-10S\n保持原文\n',
    defaults: {
      duration: 10,
      resolution: '720p',
      ratio: '9:16',
      generateAudio: true,
      watermark: false,
    },
  }
}

/**
 * 创建一个通过 schema 与交叉校验的 policy 配置。
 * @returns 可直接传给策略与自动批准装配的配置。
 */
export function validPolicyConfig(): ApprovalConfig {
  return {
    preset: 'yootun-weixin-video',
    toolName: 'mcp__yootun-agent__yootun_video_task_create',
  }
}

/**
 * 创建一个通过 schema 与交叉校验的完整 policy 角色配置。
 * @returns 可直接传给插件 `apply` 的 policy 配置。
 */
export function validPolicyRoleConfig(): Config {
  return {
    role: 'policy',
    approval: validPolicyConfig(),
    collect: { windowMs: 2_500, maxItems: 9, judgeTimeoutMs: 90_000 },
  }
}

/**
 * 创建关闭宿主编排的 policy 角色配置；旧基线测试用它回到旧模型编排工具集。
 * @returns 可直接传给插件 `apply` 的 policy 配置。
 */
export function legacyPolicyRoleConfig(): Config {
  const base = validPolicyRoleConfig()
  if (base.role !== 'policy') throw new Error('unreachable')
  return { ...base, orchestration: false }
}

/**
 * 创建一个通过 schema 与交叉校验的 tools 配置。
 * @returns 可直接传给工作流解析器与工具装配的配置。
 */
export function validConfig(): ToolsConfig {
  return {
    role: 'tools',
    versions: [carAdVersion()],
    defaultVersion: 'car-ad',
    staging: { dir: '', ttlMs: 7200000, maxBytes: 10485760 },
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
    send: { maxBytes: 10485760, timeoutMs: 120000 },
    generation: { channel: 'ark', model: 'doubao-seedance-2-0-mini-260615' },
  }
}

/**
 * 创建含两个版本的 tools 配置；默认版本仍为 car-ad。
 * @returns 可直接传给工作流解析器与工具装配的多版本配置。
 */
export function validMultiVersionConfig(): ToolsConfig {
  return { ...validConfig(), versions: [carAdVersion(), carAd10sVersion()] }
}
