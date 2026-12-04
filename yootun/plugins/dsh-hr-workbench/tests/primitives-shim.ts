/**
 * 测试专用官方原子件桶文件：jsdom 测试只加载实际消费的原子件，避免把
 * primitives 全量桶（shiki/katex/markdown 运行时）拖进测试图。骨架单元只消费
 * SegmentedTabs；后续单元页面接入时按需补充（Button/Input/Modal/Tag/Toast 等）。
 * @module
 */
export { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedTabs.tsx'
