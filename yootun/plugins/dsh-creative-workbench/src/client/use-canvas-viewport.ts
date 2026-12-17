/**
 * 创作台内嵌画布视口 hook（StudioCanvas 专属）：把「有限容器内等比居中、
 * 滚轮 / 按钮缩放、指针平移、容器变化重新夹取」收敛为一个封闭视口状态机。
 * 交互基线（实施单 UX-01）——
 *
 * - 模式：`fit`（适应窗口，CSS max 约束等比居中）与 `free`（按比例定宽 +
 *   平移）两态；fit 是初始态，切图（`assetKey` 变化）重置回 fit。
 * - 缩放：统一 ×1.15 曲线，上限 400%；下限分基线与会话两层——适配比例 ≥ 25%
 *   的普通图恒为 25% 基线；大图小容器的适配比例低于 25% 时（fit 本身是合法
 *   起点）以 fit 的单步缩放值开启 free 会话，会话内下限随窗口变小放宽、窗口
 *   变大不回升，已到达的低比例放大后仍可缩回；切图、适应窗口、原始大小重建
 *   会话，旧会话下限不泄漏。滚轮 / 按钮 / 键盘的缩小恒不增大、放大恒从当前
 *   比例平滑起步，切图与窗口变化后仍单调。
 *   滚轮以指针为锚（指针下的图像点缩放前后不动），按钮与键盘以容器中心为锚；
 *   fit → free 的首步从当前 fit 比例无缝起步，图像不跳变。
 * - 滚轮：非 passive 监听挂在画布面元素上并 `preventDefault`，画布外滚动
 *   不受影响；`ctrlKey` / `metaKey` 滚轮放行给浏览器页面缩放，不抢快捷键。
 * - 平移：free 模式指针拖拽（Pointer Capture，触屏同径）与方向键步进；
 *   偏移按「缩放后图像不小于容器时贴边、否则居中」夹取，放大后所有边缘都
 *   可达且图像不会被拖丢。
 * - 测量：{@link https://developer.mozilla.org/docs/Web/API/ResizeObserver | ResizeObserver}
 *   跟踪画布内容区尺寸；free 模式下容器变小立即重新夹取。观察器缺失的环境
 *   （如 jsdom）退化为不做容器适配，交互路径仍可由事件驱动验证。
 * @module
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'

/** 缩放比例下限（25%）。 */
const SCALE_MIN = 0.25
/** 缩放比例上限（400%）。 */
const SCALE_MAX = 4
/** 单次缩放倍率（滚轮 / 按钮 / 键盘统一曲线）。 */
const SCALE_FACTOR = 1.15
/** 方向键单步平移量（CSS 像素；hook 与组件的键盘入口共用）。 */
export const CANVAS_PAN_STEP = 40

/** 画布内容区的测量尺寸（CSS 像素）。 */
export interface CanvasBox {
  readonly width: number
  readonly height: number
}

/** 视口的可变状态（模式 + 自由比例 + 会话下限 + 中心偏移；fit 模式不消费下限）。 */
interface ViewportState {
  readonly mode: 'fit' | 'free'
  readonly zoomScale: number
  /** 本轮 free 会话的缩放下限（见 {@linkcode scaleFloorOf}）；fit 模式不消费。 */
  readonly floor: number
  readonly offset: { readonly x: number; readonly y: number }
}

/** fit 模式初始态（floor 仅占位；进入 free 时按当前 fit 重算）。 */
const INITIAL_VIEWPORT: ViewportState = { mode: 'fit', zoomScale: 1, floor: SCALE_MIN, offset: { x: 0, y: 0 } }

/**
 * fit 显示比例：min(1, 容器宽 / 图宽, 容器高 / 图高)；未测量或容器无有效尺寸
 * 时按原尺寸（与 CSS max 约束在无约束下的退化一致，不影响最终渲染——fit 渲染
 * 恒走 CSS）。零尺寸容器走同一条路径：0 比例会在缩放的锚定除法里产生 NaN 偏移。
 */
function fitScaleOf(box: CanvasBox | null, width: number, height: number): number {
  if (box === null || width <= 0 || height <= 0 || box.width <= 0 || box.height <= 0) return 1
  return Math.min(1, box.width / width, box.height / height)
}

/**
 * 夹取中心偏移：缩放后图像超出容器才允许位移，极值恰使图像边缘贴容器边缘；
 * 图像不超容器时锁 0（保持居中）。
 */
function clampOffsetOf(
  offset: { readonly x: number; readonly y: number },
  scale: number,
  box: CanvasBox | null,
  width: number,
  height: number,
): { x: number; y: number } {
  if (box === null || width <= 0 || height <= 0) return { x: offset.x, y: offset.y }
  const maxX = Math.max(0, (width * scale - box.width) / 2)
  const maxY = Math.max(0, (height * scale - box.height) / 2)
  return {
    x: Math.min(maxX, Math.max(-maxX, offset.x)),
    y: Math.min(maxY, Math.max(-maxY, offset.y)),
  }
}

/** 比例夹取到交互区间（下限动态，归一到 1e-9，消除 ×1.15 曲线的链式浮点误差）。 */
function clampScaleOf(scale: number, floor: number): number {
  const clamped = Math.min(SCALE_MAX, Math.max(floor, scale))
  return Math.round(clamped * 1e9) / 1e9
}

/**
 * free 会话的缩放下限：基线 {@linkcode SCALE_MIN}；适配比例低于基线时（大图
 * 小容器，fit 本身是合法起点）放到 fit 的单步缩放值，使首次缩小有效、首次
 * 放大不被截断。作为会话初值在进入 free 时确定；会话内与当时的 fit 下界取
 * min（窗口变小放宽、变大不回升），已到达的低比例放大后仍可缩回。
 */
function scaleFloorOf(fitScale: number): number {
  return fitScale >= SCALE_MIN ? SCALE_MIN : fitScale / SCALE_FACTOR
}

/** 拖拽会话（按下时刻的指针与偏移基准）。 */
interface DragSession {
  readonly pointerId: number
  readonly startX: number
  readonly startY: number
  readonly originX: number
  readonly originY: number
}

/** hook 的输入：原图像素（解码前用协议记录值兜底）与图像可用性。 */
export interface CanvasViewportOptions {
  /** 切图重置键（`(runId:index:assetId)` 形式；变化即重置回 fit）。 */
  readonly assetKey: string
  /** 原图显示宽（像素；naturalWidth 未解码前由协议记录宽兜底）。 */
  readonly naturalWidth: number
  /** 原图显示高（像素）。 */
  readonly naturalHeight: number
  /** 原图是否可交互（ready 态）；占位阶段缩放 / 平移一律不生效。 */
  readonly hasImage: boolean
}

/** hook 的输出：视口状态、元素挂载点与全部交互入口。 */
export interface CanvasViewport {
  /** 当前模式。 */
  readonly mode: 'fit' | 'free'
  /** 当前有效显示比例（fit 模式为 fit 比例，free 模式为自由比例）。 */
  readonly displayScale: number
  /** 相对容器中心的偏移（free 模式渲染用；fit 恒 0）。 */
  readonly offset: { readonly x: number; readonly y: number }
  /** 拖拽进行中（光标反馈用）。 */
  readonly dragging: boolean
  /** 画布面元素 ref（滚轮监听与指针捕获的挂载点）。 */
  readonly stageRef: RefObject<HTMLDivElement | null>
  /** 画布内容层元素 ref（ResizeObserver 测量点）。 */
  readonly innerRef: RefObject<HTMLDivElement | null>
  /** 回到适应窗口（双击与工具条按钮入口）。 */
  applyFit(): void
  /** 原始大小（100%，居中）。 */
  applyActual(): void
  /** 按钮 / 键盘缩放（容器中心为锚；`1` 放大 `-1` 缩小）。 */
  zoomStep(direction: 1 | -1): void
  /** 方向键平移（free 模式生效）。 */
  panBy(dx: number, dy: number): void
  /** 指针事件入口（组件原样接到画布面元素）。 */
  onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void
  onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void
  onPointerUp(event: ReactPointerEvent<HTMLDivElement>): void
  onPointerCancel(event: ReactPointerEvent<HTMLDivElement>): void
}

/**
 * Own the canvas viewport state machine. See the module contract.
 * @param options - asset reset key, natural image size, and image availability.
 * @returns the viewport state and interaction entries.
 */
export function useCanvasViewport(options: CanvasViewportOptions): CanvasViewport {
  const { assetKey, naturalWidth, naturalHeight, hasImage } = options
  const [viewport, setViewport] = useState<ViewportState>(INITIAL_VIEWPORT)
  const [dragging, setDragging] = useState(false)
  const [innerSize, setInnerSize] = useState<CanvasBox | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const innerBoxRef = useRef<CanvasBox | null>(null)
  const dragRef = useRef<DragSession | null>(null)

  // 事件处理器经 ref 取最新闭包：滚轮监听只装一次（非 passive），状态取值
  // 不随重渲染重装。
  const handlersRef = useRef({
    hasImage,
    naturalWidth,
    naturalHeight,
    innerSize,
    zoomAt: (_direction: 1 | -1, _anchorX: number, _anchorY: number): void => {},
  })
  handlersRef.current.hasImage = hasImage
  handlersRef.current.naturalWidth = naturalWidth
  handlersRef.current.naturalHeight = naturalHeight
  handlersRef.current.innerSize = innerSize

  // 缩放核心：以 anchor（相对容器中心）为锚按统一曲线缩放；fit → free 从
  // 当前 fit 比例起步，指针下的图像点保持不动。函数式更新合并同帧连续事件。
  handlersRef.current.zoomAt = (direction, anchorX, anchorY): void => {
    setViewport(previous => {
      const box = innerBoxRef.current
      const fitScale = fitScaleOf(box, naturalWidth, naturalHeight)
      const currentScale = previous.mode === 'fit' ? fitScale : previous.zoomScale
      // 会话下限：fit 进入时按当前 fit 确定；free 内与当时 fit 下界取 min，
      // 只放宽不回升——放大不抬高下限，已到达低点始终可缩回；fit 重置或切图
      // 重建会话时重新计算，旧下限不跨会话。
      const floor = previous.mode === 'fit'
        ? scaleFloorOf(fitScale)
        : Math.min(previous.floor, scaleFloorOf(fitScale))
      const nextScale = clampScaleOf(
        direction > 0 ? currentScale * SCALE_FACTOR : currentScale / SCALE_FACTOR,
        floor,
      )
      const previousOffset = previous.mode === 'fit' ? { x: 0, y: 0 } : previous.offset
      const offset = {
        x: anchorX - (anchorX - previousOffset.x) * (nextScale / currentScale),
        y: anchorY - (anchorY - previousOffset.y) * (nextScale / currentScale),
      }
      return {
        mode: 'free',
        zoomScale: nextScale,
        floor,
        offset: clampOffsetOf(offset, nextScale, box, naturalWidth, naturalHeight),
      }
    })
  }

  // 滚轮：只挂画布面；Ctrl/Meta 放行浏览器缩放；指针为锚。监听一次、处理器
  // 经 ref 取最新。
  useEffect(() => {
    const stage = stageRef.current
    if (stage === null) return
    const onWheel = (event: WheelEvent): void => {
      if (event.defaultPrevented) return
      if (event.ctrlKey || event.metaKey) return
      if (!handlersRef.current.hasImage) return
      event.preventDefault()
      const rect = stage.getBoundingClientRect()
      const anchorX = event.clientX - rect.left - rect.width / 2
      const anchorY = event.clientY - rect.top - rect.height / 2
      handlersRef.current.zoomAt(event.deltaY < 0 ? 1 : -1, anchorX, anchorY)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => { stage.removeEventListener('wheel', onWheel) }
  }, [])

  // 容器测量：free 模式重夹取与 fit 比例计算的输入。观察器缺失的环境跳过。
  useEffect(() => {
    const inner = innerRef.current
    if (inner === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (rect === undefined) return
      const box: CanvasBox = { width: rect.width, height: rect.height }
      innerBoxRef.current = box
      setInnerSize(box)
    })
    observer.observe(inner)
    return () => { observer.disconnect() }
  }, [])

  // free 模式跟随容器：容器变小后立即重新夹取，放大状态与边缘可达性保持。
  useEffect(() => {
    setViewport(previous => {
      if (previous.mode !== 'free') return previous
      const offset = clampOffsetOf(previous.offset, previous.zoomScale, innerBoxRef.current, naturalWidth, naturalHeight)
      return offset.x === previous.offset.x && offset.y === previous.offset.y
        ? previous
        : { ...previous, offset }
    })
  }, [innerSize, naturalWidth, naturalHeight, viewport.mode])

  // 切图重置：新作品回到适应窗口。
  useEffect(() => {
    setViewport(INITIAL_VIEWPORT)
    setDragging(false)
    dragRef.current = null
  }, [assetKey])

  const applyFit = useCallback((): void => {
    setViewport(INITIAL_VIEWPORT)
  }, [])

  const applyActual = useCallback((): void => {
    // 原始大小同样开启新的 free 会话：下限按当前 fit 重算，不继承旧会话。
    setViewport({
      mode: 'free',
      zoomScale: 1,
      floor: scaleFloorOf(fitScaleOf(innerBoxRef.current, handlersRef.current.naturalWidth, handlersRef.current.naturalHeight)),
      offset: { x: 0, y: 0 },
    })
  }, [])

  const zoomStep = useCallback((direction: 1 | -1): void => {
    handlersRef.current.zoomAt(direction, 0, 0)
  }, [])

  const panBy = useCallback((dx: number, dy: number): void => {
    if (!handlersRef.current.hasImage) return
    setViewport(previous => {
      if (previous.mode !== 'free') return previous
      const offset = clampOffsetOf(
        { x: previous.offset.x + dx, y: previous.offset.y + dy },
        previous.zoomScale,
        innerBoxRef.current,
        handlersRef.current.naturalWidth,
        handlersRef.current.naturalHeight,
      )
      return { ...previous, offset }
    })
  }, [])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !handlersRef.current.hasImage) return
    // 控件（工具条 / 重试按钮）上的按下不属于拖拽：捕获会把后续 click 一并
    // 重定向到画布面，吞掉按钮的点击。
    if (event.target !== null && event.target instanceof Element && event.target.closest('button') !== null) return
    // fit 模式图像已完整居中，拖拽无位移（夹取恒 0），不进入拖拽会话。
    if (viewport.mode !== 'free') return
    const stage = event.currentTarget
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewport.offset.x,
      originY: viewport.offset.y,
    }
    stage.setPointerCapture(event.pointerId)
    setDragging(true)
  }, [viewport.mode, viewport.offset.x, viewport.offset.y])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (drag === null || event.pointerId !== drag.pointerId) return
    setViewport(previous => {
      if (previous.mode !== 'free') return previous
      const offset = clampOffsetOf(
        {
          x: drag.originX + (event.clientX - drag.startX),
          y: drag.originY + (event.clientY - drag.startY),
        },
        previous.zoomScale,
        innerBoxRef.current,
        handlersRef.current.naturalWidth,
        handlersRef.current.naturalHeight,
      )
      return { ...previous, offset }
    })
  }, [])

  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current === null || dragRef.current.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
  }, [])

  const fitScale = fitScaleOf(innerSize, naturalWidth, naturalHeight)

  return {
    mode: viewport.mode,
    displayScale: viewport.mode === 'fit' ? fitScale : viewport.zoomScale,
    offset: viewport.offset,
    dragging,
    stageRef,
    innerRef,
    applyFit,
    applyActual,
    zoomStep,
    panBy,
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  }
}
