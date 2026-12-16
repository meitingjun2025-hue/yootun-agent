/**
 * 测试专用官方原子件桶文件：jsdom 测试只加载实际消费的原子件，避免把
 * primitives 全量桶（shiki/katex/markdown 运行时）拖进测试图。本包直接消费
 * Button / SegmentedTabs / StateDot，并经 kit 的 DataState（empty 态的
 * emptyAction 槽位）间接消费 Button，其余原子件未使用。
 * @module
 */
export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'
export { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedTabs.tsx'
export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
