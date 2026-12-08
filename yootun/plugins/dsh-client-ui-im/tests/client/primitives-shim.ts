/**
 * 测试专用官方原子件桶文件：jsdom 测试只加载分区实际消费的原子件，避免
 * primitives 全量桶（shiki/katex/markdown 运行时）拖进测试图（同接入层
 * tests/client/primitives-shim.ts 口径）。
 * @module
 */
export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'
export { Input } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Input.tsx'
export { Modal } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Modal.tsx'
export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
