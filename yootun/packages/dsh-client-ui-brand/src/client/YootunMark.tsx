/** 侧边栏品牌占位组件：yootun 海豚吉祥物位图（与首屏/快捷方式同一品牌形象；
    分册 06 第二轮真机反馈定案：原鲸尾单色 mark 与官方 FishLogo 视觉近似致误认，弃用）。 */
import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { WorkbenchAccessService } from '@yootun/dsh-workbench-access/client'
import heroMarkUrl from './assets/hero-mark.png'
import css from './brand.module.css'

/** 品牌名组件读取工作台可见性服务的桥：服务就绪前为 undefined，就绪后通知重渲染。 */
export interface WorkbenchAccessStore {
  getSnapshot(): WorkbenchAccessService | undefined
  subscribe(listener: () => void): () => void
}

type EmployeeFace = NonNullable<WorkbenchAccessService['employee']>

/** 不改动宿主布局时返回的空操作还原函数。 */
const KEEP_HOST_LAYOUT: () => void = () => undefined

/** 服务尚未就绪时的空员工读面：不显示、不通知。 */
const NO_EMPLOYEE: EmployeeFace = {
  getSnapshot: () => null,
  subscribe: () => () => undefined,
}

/**
 * 让宿主品牌行把 mark 右侧的剩余宽度分给名字并让文字水平居中。官方
 * `sidebar.brand.name` slot 不提供布局扩展点，这里直接设置宿主两层容器的 flex 属性。
 * 品牌行结构不符时不改动宿主，名字保持紧跟 mark 的默认排布。
 * @param name - 品牌名文字节点。
 * @returns 把上述属性还原为原值的函数。
 */
function centerInBrandRow(name: HTMLElement | null): () => void {
  if (name === null) return KEEP_HOST_LAYOUT
  // 官方结构：带 data-window-drag 的行 > 品牌（按钮或 span）> 品牌行 > [mark 容器, 名字容器]。
  // slot 在占位组件外包 display:contents 节点，名字节点经任意层包装落在名字容器内。
  const brand = name.closest('[data-window-drag]')?.firstElementChild ?? null
  const identity = brand?.firstElementChild ?? null
  const mark = identity?.firstElementChild ?? null
  const nameBox = identity?.lastElementChild ?? null
  if (brand === null || !(identity instanceof HTMLElement) || mark === null || !(nameBox instanceof HTMLElement)) {
    return KEEP_HOST_LAYOUT
  }
  // 结构约束：品牌只含品牌行；品牌行恰为 mark 容器与名字容器两项，名字容器包含本节点。
  if (brand.children.length !== 1 || identity.children.length !== 2) return KEEP_HOST_LAYOUT
  if (mark.querySelector('img') === null || !nameBox.contains(name)) return KEEP_HOST_LAYOUT
  const identityGrow = identity.style.flexGrow
  const nameBoxGrow = nameBox.style.flexGrow
  const nameBoxJustify = nameBox.style.justifyContent
  identity.style.flexGrow = '1'
  nameBox.style.flexGrow = '1'
  nameBox.style.justifyContent = 'center'
  return () => {
    identity.style.flexGrow = identityGrow
    nameBox.style.flexGrow = nameBoxGrow
    nameBox.style.justifyContent = nameBoxJustify
  }
}

/**
 * 品牌名文字：挂载时让宿主品牌行居中本节点，卸载时还原宿主布局。
 * @param props.name - 员工显示名。
 * @returns the name text.
 */
function EmployeeNameLabel({ name }: { name: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => centerInBrandRow(ref.current), [])
  return <span ref={ref} className={css.employeeName} title={name}>{name}</span>
}

/**
 * 侧边栏品牌 mark：按宿主请求的方形尺寸渲染 yootun 潜水员头像。
 * @param props - Host-supplied mark presentation.
 * @returns the yootun mark.
 */
export function YootunMark({ size }: SidebarBrandMarkOwnerProps) {
  return <img src={heroMarkUrl} width={size} height={size} alt="" />
}

/**
 * 侧边栏品牌名：显示当前激活 key 解析出的员工显示名，并在 mark 右侧的剩余宽度内
 * 水平居中；未解析时返回 null，保持纯 mark 方案，同时继续阻断宿主的通用文字 fallback。
 * @param props.access - 工作台可见性服务的读取桥。
 * @returns the employee display name, or null while unresolved.
 */
export function YootunName(props: { access: WorkbenchAccessStore }): ReactNode {
  const service = useSyncExternalStore(props.access.subscribe, props.access.getSnapshot, props.access.getSnapshot)
  const face = service?.employee ?? NO_EMPLOYEE
  const employee = useSyncExternalStore(face.subscribe, face.getSnapshot, face.getSnapshot)
  const name = employee?.displayName
  if (name === undefined || name === '') return null
  return <EmployeeNameLabel name={name} />
}
