/**
 * 测试专用官方原子件桶文件：jsdom 测试只加载实际消费的原子件，避免把
 * primitives 全量桶（shiki/katex/markdown 运行时）拖进测试图。本包消费：
 * Button（页头 / 行内 / 弹窗动作）、Checkbox（清除 Key 与工作台选择）、
 * Input（搜索 / 表单 / Key）、Menu（弹窗内角色选择）、Modal（三个弹窗）、
 * SegmentedControl（配额调整方向）、SegmentedTabs（员工 / 角色页签）、
 * StateDot（header 状态）、Tag（角色
 * 工作台标签）、Toast（一次性通知）。本测试面不导出菜单命令面板。
 * @module
 */
export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'
export { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Checkbox.tsx'
export { Input } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Input.tsx'
export { JsonTree } from '@deepseek-ai/dsh-client-ui-primitives/src/client/JsonTree.tsx'
export { Menu } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Menu.tsx'
export { Modal } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Modal.tsx'
export { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedControl.tsx'
export { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedTabs.tsx'
export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
export { Tag } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Tag.tsx'
export { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
export { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Tooltip.tsx'
export { useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives/src/client/use-clipboard-copy.ts'
