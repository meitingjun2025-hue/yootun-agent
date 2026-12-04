/**
 * 测试专用官方原子件桶文件：jsdom 测试只加载实际消费的原子件，避免把
 * primitives 全量桶（shiki/katex/markdown 运行时）拖进测试图。当前消费：
 * SegmentedTabs（页签）、Button（导入确认 / 重试 / 刷新）、Tag（跳过行状态）、
 * StateDot（header 状态行）、Toast（导入成功通知）；Input/Modal 等随 6b
 * 弹窗接入时补充。
 * @module
 */
export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'
export { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedTabs.tsx'
export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
export { Tag } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Tag.tsx'
export { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
