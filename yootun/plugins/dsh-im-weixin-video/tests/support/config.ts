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
    name: '汽车广告',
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
 * 创建一个通过 schema 与交叉校验的 tools 配置。
 * @returns 可直接传给工作流解析器与工具装配的配置。
 */
export function validConfig(): ToolsConfig {
  return {
    role: 'tools',
    versions: [carAdVersion()],
    defaultVersion: 'car-ad',
    staging: { dir: '', ttlMs: 7200000, maxBytes: 10485760 },
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36 },
    send: { maxBytes: 10485760, timeoutMs: 120000 },
  }
}
