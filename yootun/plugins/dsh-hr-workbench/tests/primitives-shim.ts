/**
 * 测试专用官方原子件桶文件：jsdom 测试只加载实际消费的原子件，避免把
 * primitives 全量桶（shiki/katex/markdown 运行时）拖进测试图。当前消费：
 * SegmentedTabs（页签 / 排序）、Button（确认 / 重试 / 刷新 / 行内动作）、
 * Tag（状态标签）、StateDot（header 状态行）、Toast（一次性通知）、Input
 * （搜索 / 表单 / 到期区间）、Modal（登记 / 撤销 / 操作记录弹窗）、Menu
 * （kit FilterMenu 的下拉与导出菜单）。
 * @module
 */
export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'
export { Input } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Input.tsx'
export { Menu } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Menu.tsx'
export { Modal } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Modal.tsx'
export { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedTabs.tsx'
export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
export { Tag } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Tag.tsx'
export { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
