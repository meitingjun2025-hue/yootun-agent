/**
 * 创作台图库状态 hook（实施单 §1.5、§3.7 流程层；画板 C 范围）：本机图库
 * 摘要分页、字面量搜索、收藏设置与参考图选择模式的数据面。职责分界——
 *
 * - 筛选轴：已应用条件（{@linkcode GalleryFilter}）与输入框实时值分开存；
 *   搜索输入经防抖合并为一次查询（间隔可注入，缺省 300ms），收藏切换立即
 *   应用；条件变化重置游标并重建列表，分页追加保留既有卡与筛选。
 * - 代次轴：员工代次（换人 / 失联快照清空）重置全部状态并重载；列表请求
 *   序号使条件变化后的在途响应失效；收藏写独立核对员工代次——换筛选不作废
 *   在途收藏，换人才作废。迟到响应一律不落地。
 * - 收藏：设置目标值而非翻转（H10）；同项写串行，在途重复点击同一目标不
 *   重复请求；乐观显示目标值，成功落地列表（收藏视图取消成功即移除该项），
 *   失败回滚显示值并经播报区报告一次。
 * - 删除：接线方删除完成后经可注入 {@linkcode GalleryInvalidationSource}
 *   推送失效通知，本 hook 从当前列表移除该作品（不重读分页）。
 * - 列表只读摘要分页（Host 默认页大小），本 hook 不请求原图；缩略图由卡片
 *   经 `useCreativeImage` 进入视口后按需读取，对象 URL 生命周期归卡片。
 * @module
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react'
import type { EmployeeObservable } from './WorkbenchPage.tsx'
import { fetchCreativeGallery, setCreativeFavorite } from './api.ts'
import { failureOf, type CreativeFailure } from './flows.ts'
import type { CreativeAssetId, CreativeGalleryItem } from './schema.ts'
import type { GalleryLocaleKey } from './gallery-locales.ts'

/** 搜索输入防抖缺省间隔（毫秒）。 */
const DEFAULT_DEBOUNCE_MS = 300

/** 已应用筛选（请求与空态判定的条件；`query` 为 `''` 表示无搜索）。 */
export interface GalleryFilter {
  readonly favoriteOnly: boolean
  readonly query: string
}

/** 一次异步结论文的播报（`id` 递增驱动重复文案的再次播报）。 */
export interface GalleryNotice {
  readonly id: number
  readonly key: GalleryLocaleKey
}

/** 删除失效通知的订阅面（接线方删除完成后推送对应作品 ID）。 */
export interface GalleryInvalidationSource {
  /** 订阅删除失效通知；返回退订函数。 */
  subscribe(listener: (assetId: CreativeAssetId) => void): () => void
}

interface GalleryInternalState {
  readonly phase: 'loading' | 'ready' | 'failed'
  readonly failure: CreativeFailure | null
  readonly filter: GalleryFilter
  readonly queryInput: string
  readonly items: readonly CreativeGalleryItem[]
  readonly nextCursor: string | null
  readonly appending: boolean
  readonly appendFailed: boolean
  readonly favoritePending: ReadonlySet<CreativeAssetId>
  readonly favoriteOverrides: ReadonlyMap<CreativeAssetId, boolean>
  readonly notice: GalleryNotice | null
}

/** hook 消费面状态（内部状态 + 收藏覆盖合并后的显示列表）。 */
export interface GalleryUiState extends GalleryInternalState {
  /** `items` 应用收藏覆盖后的显示列表（分页顺序不变）。 */
  readonly viewItems: readonly CreativeGalleryItem[]
}

type GalleryInternalAction =
  | { type: 'reset' }
  | { type: 'page.loading'; filter: GalleryFilter }
  | { type: 'page.ready'; filter: GalleryFilter; items: readonly CreativeGalleryItem[]; nextCursor: string | null }
  | { type: 'page.failed'; failure: CreativeFailure }
  | { type: 'append.start' }
  | { type: 'append.ready'; items: readonly CreativeGalleryItem[]; nextCursor: string | null }
  | { type: 'append.failed' }
  | { type: 'filter.queryInput'; text: string }
  | { type: 'favorite.pending'; assetId: CreativeAssetId; target: boolean }
  | { type: 'favorite.applied'; assetId: CreativeAssetId; favorite: boolean }
  | { type: 'favorite.failed'; assetId: CreativeAssetId; noticeId: number }
  | { type: 'item.removed'; assetId: CreativeAssetId }

/** 初始状态（未加载、默认全部、无搜索）。 */
function initialGalleryState(): GalleryInternalState {
  return {
    phase: 'loading',
    failure: null,
    filter: { favoriteOnly: false, query: '' },
    queryInput: '',
    items: [],
    nextCursor: null,
    appending: false,
    appendFailed: false,
    favoritePending: new Set(),
    favoriteOverrides: new Map(),
    notice: null,
  }
}

/** reducer：首页三态、追加、收藏覆盖与移除；迟到响应在 dispatch 前已被序号拦截。 */
function galleryReducer(state: GalleryInternalState, action: GalleryInternalAction): GalleryInternalState {
  switch (action.type) {
    case 'reset':
      return initialGalleryState()
    case 'page.loading':
      return {
        ...state,
        phase: 'loading',
        failure: null,
        filter: action.filter,
        items: [],
        nextCursor: null,
        appending: false,
        appendFailed: false,
      }
    case 'page.ready':
      return { ...state, phase: 'ready', failure: null, filter: action.filter, items: action.items, nextCursor: action.nextCursor }
    case 'page.failed':
      return { ...state, phase: 'failed', failure: action.failure }
    case 'append.start':
      return { ...state, appending: true, appendFailed: false }
    case 'append.ready':
      return {
        ...state,
        appending: false,
        appendFailed: false,
        items: [...state.items, ...action.items],
        nextCursor: action.nextCursor,
      }
    case 'append.failed':
      return { ...state, appending: false, appendFailed: true }
    case 'filter.queryInput':
      return { ...state, queryInput: action.text }
    case 'favorite.pending': {
      const pending = new Set(state.favoritePending)
      pending.add(action.assetId)
      const overrides = new Map(state.favoriteOverrides)
      overrides.set(action.assetId, action.target)
      return { ...state, favoritePending: pending, favoriteOverrides: overrides }
    }
    case 'favorite.applied': {
      const pending = new Set(state.favoritePending)
      pending.delete(action.assetId)
      const overrides = new Map(state.favoriteOverrides)
      overrides.delete(action.assetId)
      const existing = state.items.some(item => item.assetId === action.assetId)
      if (!existing) return { ...state, favoritePending: pending, favoriteOverrides: overrides }
      // 收藏视图取消收藏成功：该项按筛选语义离开当前列表（§1.5）。
      if (state.filter.favoriteOnly && action.favorite === false) {
        return {
          ...state,
          items: state.items.filter(item => item.assetId !== action.assetId),
          favoritePending: pending,
          favoriteOverrides: overrides,
        }
      }
      return {
        ...state,
        items: state.items.map(item => (item.assetId === action.assetId ? { ...item, favorite: action.favorite } : item)),
        favoritePending: pending,
        favoriteOverrides: overrides,
      }
    }
    case 'favorite.failed': {
      const pending = new Set(state.favoritePending)
      pending.delete(action.assetId)
      const overrides = new Map(state.favoriteOverrides)
      overrides.delete(action.assetId)
      return {
        ...state,
        favoritePending: pending,
        favoriteOverrides: overrides,
        notice: { id: action.noticeId, key: 'gallery.favoriteFailed' },
      }
    }
    case 'item.removed': {
      const overrides = new Map(state.favoriteOverrides)
      overrides.delete(action.assetId)
      const pending = new Set(state.favoritePending)
      pending.delete(action.assetId)
      return {
        ...state,
        items: state.items.filter(item => item.assetId !== action.assetId),
        favoriteOverrides: overrides,
        favoritePending: pending,
      }
    }
  }
}

/** hook 消费面：状态 + 动作（组件保持纯展示）。 */
export interface GalleryController {
  readonly state: GalleryUiState
  readonly actions: {
    /** 更新搜索输入原文（防抖到期后应用；`''` 取消搜索）。 */
    setQueryInput(text: string): void
    /** 切换全部 / 已收藏（立即应用并重置游标）。 */
    setFavoriteOnly(favoriteOnly: boolean): void
    /** 清除搜索（清输入并立即恢复无搜索条件）。 */
    clearSearch(): void
    /** 重新读取当前条件的第一页（失败重试入口）。 */
    reload(): void
    /** 追加下一页（仅在就绪且有下一页游标时有效）。 */
    loadMore(): void
    /** 设置收藏目标值（同项串行；失败回滚并播报）。 */
    setFavorite(assetId: CreativeAssetId, favorite: boolean): void
  }
}

/** hook 注入面。 */
export interface UseGalleryOptions {
  /** 员工读面；null / undefined（未解析）时不加载业务数据。 */
  employee: EmployeeObservable | null | undefined
  /** 搜索输入防抖间隔（毫秒）；测试注入 0 即同步节奏。 */
  debounceMs?: number | undefined
  /** 删除失效通知源（接线方删除完成后推送；缺省不订阅）。 */
  invalidations?: GalleryInvalidationSource | undefined
}

/**
 * 图库状态控制器：见模块文档。挂载即按员工读取第一页；条件变化、换人与
 * 卸载经请求序号、防抖计时器与收藏写链清理隔离全部在途异步。
 * @param options - employee seat, debounce interval and invalidation source.
 * @returns the state controller.
 */
export function useGallery(options: UseGalleryOptions): GalleryController {
  const { employee, debounceMs = DEFAULT_DEBOUNCE_MS, invalidations } = options
  const employeeKey = useSyncExternalStore(
    employee?.subscribe ?? subscribeNone,
    employee?.getSnapshot ?? returnNullSnapshot,
    returnNullSnapshot,
  )
  const employeeId = employeeKey?.employeeId ?? null

  const [state, dispatch] = useReducer(galleryReducer, undefined, initialGalleryState)
  // 列表请求序号：条件变化、重载与换人递增，使在途列表响应失效。
  const listSeqRef = useRef(0)
  // 员工代次镜像：收藏写落地前核对（换筛选不作废收藏，换人才作废）。
  const employeeIdRef = useRef<string | null>(employeeId)
  // 搜索防抖计时器与收藏写链（同项串行）。
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const favoriteChainsRef = useRef(new Map<CreativeAssetId, Promise<void>>())
  const noticeSeqRef = useRef(0)

  const clearDebounce = useCallback((): void => {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  /** 应用一组筛选：重置游标、重建列表；`query` 直传原文（Host 负责裁剪）。 */
  const applyFilter = useCallback((favoriteOnly: boolean, rawQuery: string): void => {
    clearDebounce()
    const query = rawQuery.trim() === '' ? '' : rawQuery
    const filter: GalleryFilter = { favoriteOnly, query }
    const seq = listSeqRef.current + 1
    listSeqRef.current = seq
    dispatch({ type: 'page.loading', filter })
    void fetchCreativeGallery({
      ...(favoriteOnly ? { favoriteOnly: true } : {}),
      ...(query === '' ? {} : { query }),
    }).then(
      page => {
        if (listSeqRef.current !== seq) return
        dispatch({ type: 'page.ready', filter, items: page.items, nextCursor: page.nextCursor })
      },
      error => {
        if (listSeqRef.current !== seq) return
        dispatch({ type: 'page.failed', failure: failureOf(error) })
      },
    )
  }, [clearDebounce])

  // 员工代次轴：换人 / 未解析 → 丢弃收藏写链、递增序号、重置状态；可信员工
  // 存在时读取第一页。
  useEffect(() => {
    employeeIdRef.current = employeeId
    favoriteChainsRef.current.clear()
    dispatch({ type: 'reset' })
    if (employeeId === null) return undefined
    applyFilter(false, '')
    return undefined
  }, [applyFilter, employeeId])

  // 卸载清理：防抖计时器不跨卸载存活（收藏写链由落地核对自然失效）。
  useEffect(() => clearDebounce, [clearDebounce])

  // 删除失效通知：接线方推送后仅从当前列表移除，不重读分页。
  useEffect(() => {
    if (invalidations === undefined || invalidations === null) return undefined
    return invalidations.subscribe(assetId => { dispatch({ type: 'item.removed', assetId }) })
  }, [invalidations])

  const setQueryInput = useCallback((text: string): void => {
    dispatch({ type: 'filter.queryInput', text })
    clearDebounce()
    // 与已应用条件一致（含双方皆空）不重查；否则防抖后应用。
    const bothEmpty = text.trim() === '' && state.filter.query === ''
    if (bothEmpty || text === state.filter.query) return
    debounceRef.current = setTimeout(() => { applyFilter(state.filter.favoriteOnly, text) }, debounceMs)
  }, [applyFilter, clearDebounce, debounceMs, state.filter])

  const setFavoriteOnly = useCallback((favoriteOnly: boolean): void => {
    if (favoriteOnly === state.filter.favoriteOnly) return
    applyFilter(favoriteOnly, state.filter.query)
  }, [applyFilter, state.filter])

  const clearSearch = useCallback((): void => {
    dispatch({ type: 'filter.queryInput', text: '' })
    if (state.filter.query === '') {
      clearDebounce()
      return
    }
    applyFilter(state.filter.favoriteOnly, '')
  }, [applyFilter, clearDebounce, state.filter])

  const reload = useCallback((): void => {
    applyFilter(state.filter.favoriteOnly, state.filter.query)
  }, [applyFilter, state.filter])

  const loadMore = useCallback((): void => {
    if (state.phase !== 'ready' || state.nextCursor === null || state.appending) return
    const cursor = state.nextCursor
    const filter = state.filter
    const seq = listSeqRef.current + 1
    listSeqRef.current = seq
    dispatch({ type: 'append.start' })
    void fetchCreativeGallery({
      ...(filter.favoriteOnly ? { favoriteOnly: true } : {}),
      ...(filter.query === '' ? {} : { query: filter.query }),
      cursor,
    }).then(
      page => {
        if (listSeqRef.current !== seq) return
        dispatch({ type: 'append.ready', items: page.items, nextCursor: page.nextCursor })
      },
      () => {
        if (listSeqRef.current !== seq) return
        dispatch({ type: 'append.failed' })
      },
    )
  }, [state])

  const setFavorite = useCallback((assetId: CreativeAssetId, favorite: boolean): void => {
    // 显示值（在途写以乐观目标为准；否则取列表值）已是目标 → 无操作（同步
    // 维护的写链保证连击在重渲染前也能读到在途目标，不重复请求）。
    const shown = state.favoriteOverrides.get(assetId)
      ?? state.items.find(item => item.assetId === assetId)?.favorite
    if (shown === favorite) return
    const issuedEmployeeId = employeeIdRef.current
    const previous = favoriteChainsRef.current.get(assetId) ?? Promise.resolve()
    const next: Promise<void> = previous.then(async () => {
      if (employeeIdRef.current !== issuedEmployeeId) return
      const noticeId = noticeSeqRef.current + 1
      noticeSeqRef.current = noticeId
      dispatch({ type: 'favorite.pending', assetId, target: favorite })
      try {
        const result = await setCreativeFavorite(assetId, favorite)
        if (employeeIdRef.current !== issuedEmployeeId) return
        dispatch({ type: 'favorite.applied', assetId, favorite: result.favorite })
      } catch {
        if (employeeIdRef.current !== issuedEmployeeId) return
        dispatch({ type: 'favorite.failed', assetId, noticeId })
      } finally {
        if (favoriteChainsRef.current.get(assetId) === next) favoriteChainsRef.current.delete(assetId)
      }
    })
    favoriteChainsRef.current.set(assetId, next)
  }, [state.favoriteOverrides, state.favoritePending, state.items])

  const viewItems = useMemo(() => state.items.map(item => {
    const override = state.favoriteOverrides.get(item.assetId)
    return override === undefined || override === item.favorite ? item : { ...item, favorite: override }
  }), [state.items, state.favoriteOverrides])

  const uiState = useMemo<GalleryUiState>(() => ({ ...state, viewItems }), [state, viewItems])

  const actions = useMemo<GalleryController['actions']>(() => ({
    setQueryInput,
    setFavoriteOnly,
    clearSearch,
    reload,
    loadMore,
    setFavorite,
  }), [clearSearch, loadMore, reload, setFavorite, setFavoriteOnly, setQueryInput])

  return useMemo(() => ({ state: uiState, actions }), [actions, uiState])
}

/** 未提供员工读面时的常量退订。 */
function subscribeNone(): () => void {
  return () => undefined
}

/** 未提供员工读面时的常量快照。 */
function returnNullSnapshot(): { employeeId: string } | null {
  return null
}
