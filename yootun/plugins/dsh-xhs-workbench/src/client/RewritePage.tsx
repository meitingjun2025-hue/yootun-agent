/**
 * 爆款仿写页（12 册 §3；旧 client.js Overlay 仿写区重译）：左栏 素材区（图片/
 * 视频 子 tab + 缩略列表 + 主题/文案方向/理解视频开关）+ 对标区 + 提交行；
 * 右栏 文案内容区按任务状态切换（空态/请求待响应/回执待核对/生成中/正在取消/
 * 已生成/失败/已取消）。上传经 media-upload 同源路由（D-2）；提交只拦截当前
 * 素材组；上传失败不丢表单。任务与上传状态在插件实例存储（RewriteStores）跨
 * 页面开关保留，页面卸载停观察不取消远端任务；未决意图（请求待响应/回执待
 * 核对）冻结原键与快照，明确另做一次才换键。发布面板随 X6 批次接入。
 * @module
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Input, Modal, SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { hostAction } from './api.ts'
import { composeFullText, formatBytes, machineErrorText, reasonText, stepLabel, toXhsPlainText, failureHint, type Translate } from './format.ts'
import css from './workbench.module.css'
import type { TaskSubmitInput, TaskVersion } from './task-machine.ts'
import type { RewriteStores } from './rewrite-stores.ts'
import type { UploadAsset } from '../upload-machine.ts'
import { EditableResult, type EditedCopy } from './EditableResult.tsx'
import { PublishPanel } from './PublishPanel.tsx'

/** 图片素材组上限（D-4 定案：功能对齐旧插件 = 9）。 */
const MAX_IMAGES = 9

export interface RewritePageProps {
  t: Translate
  /** 插件实例级仿写存储（任务机、上传机与订阅座位；跨页面开关保留，不跨实例共享）。 */
  stores: RewriteStores
}

/**
 * Render the rewrite page (素材区 + 对标区 | 文案内容区).
 * @param props - page translator and the plugin-instance rewrite stores.
 * @returns the page node.
 */
export function RewritePage(props: RewritePageProps): ReactNode {
  const t = props.t
  const stores = props.stores
  const taskMachine = stores.taskMachine
  const upload = stores.upload
  const [mediaTab, setMediaTab] = useState<'images' | 'video'>('images')
  const [, setUploadTick] = useState(0)
  useEffect(() => stores.uploadSubscribe(() => { setUploadTick(tick => tick + 1) }), [stores])
  const machineState = useSyncExternalStore(
    stores.taskSubscribe,
    () => taskMachine.get(),
    () => taskMachine.get(),
  )
  const imageInputRef = useRef<HTMLInputElement>(null)
  const videoInputRef = useRef<HTMLInputElement>(null)
  const [uploadError, setUploadError] = useState('')
  const [theme, setTheme] = useState('')
  const [direction, setDirection] = useState('')
  const [understandVideo, setUnderstandVideo] = useState(false)
  const [refNote, setRefNote] = useState('')
  const [refAccount, setRefAccount] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [confirmingRegen, setConfirmingRegen] = useState(false)
  const [edited, setEdited] = useState<EditedCopy | null>(null)
  const [copyState, setCopyState] = useState('')
  const submitLockRef = useRef(false)
  const { task, versions, error, failure, pending, reason } = machineState
  const taskStatus = task?.taskStatus ?? 'idle'
  const isTerminal = taskStatus === 'succeeded' || taskStatus === 'failed' || taskStatus === 'cancelled'
  const processing = task !== null && !isTerminal
  const cancelling = task?.cancelRequested === true && !isTerminal
  const canCancel = task !== null && !isTerminal && !cancelling
  const pendingAwaiting = pending !== null && pending.phase === 'awaiting'
  const pendingUnclear = pending !== null && pending.phase === 'pending'
  const pendingRetryable = pendingUnclear && error !== 'createConflict'

  // 发布面板账号来源：与账号管理页同一本地投影（只取会话有效账号）。
  const [publishAccounts, setPublishAccounts] = useState<Array<{ accountId: string; nickname: string | null }>>([])
  useEffect(() => {
    if (taskStatus !== 'succeeded') return
    void hostAction('accounts.list').then(res => {
      const rows = Array.isArray(res.accounts) ? res.accounts as Array<{ accountId: string; nickname: string | null; sessionStatus: string }> : []
      setPublishAccounts(rows.filter(row => row.sessionStatus === 'ok'))
    }).catch(() => { setPublishAccounts([]) })
  }, [taskStatus])

  const imageAssets = upload.list('image')
  const videoAsset = upload.list('video')[0] ?? null

  // 页面开关：挂载恢复观察、卸载停止观察（任务与上传都不取消，状态存插件实例
  // 存储，重新进入页面 resume 继续；未决意图与已获 ID 不因切页丢失）。
  useEffect(() => {
    void taskMachine.resume()
    upload.resume()
    return () => {
      taskMachine.stop()
      upload.stopAll()
      setConfirmingCancel(false)
    }
  }, [taskMachine, upload])

  // 单版编辑态：随任务切换（重新生成）以最新结果重新初始化。
  useEffect(() => {
    if (versions === null || versions.length === 0 || task === null) return
    if (edited !== null && edited.taskId === task.taskId) return
    const first = versions[0]
    if (first === undefined) return
    setEdited({ taskId: task.taskId, title: first.title, body: toXhsPlainText(first.body), tags: [...first.tags], saved: false })
  }, [versions, task, edited])

  const pickAndUpload = async (kind: 'image' | 'video'): Promise<void> => {
    setUploadError('')
    const input = kind === 'image' ? imageInputRef.current : videoInputRef.current
    input?.click()
  }

  const onFilesChosen = async (kind: 'image' | 'video', fileList: FileList | null): Promise<void> => {
    if (fileList === null || fileList.length === 0) return
    if (kind === 'image') {
      // 竞态保护：对话框选择期间列表可能已被补满；超出上限的文件静默丢弃。
      const remaining = MAX_IMAGES - upload.list('image').length
      const files = [...fileList].slice(0, Math.max(0, remaining))
      for (const file of files) {
        await upload.start({
          kind: 'image', name: file.name, size: file.size, mime: file.type,
          previewUrl: URL.createObjectURL(file), file,
        })
      }
      if (files.length === 0) setUploadError(t('material.uploadFailed'))
    } else {
      // 视频重选 = 覆盖同一素材：先停掉旧视频的轮询再启动新上传。
      const previous = upload.list('video')[0]
      if (previous !== undefined) upload.remove(previous.id)
      const file = fileList[0]
      if (file !== undefined) {
        await upload.start({
          kind: 'video', name: file.name, size: file.size, mime: file.type,
          previewUrl: URL.createObjectURL(file), file,
        })
      }
    }
  }

  const removeAsset = (asset: UploadAsset): void => {
    upload.remove(asset.id)
  }

  const submittingGroup = mediaTab === 'images' ? imageAssets : (videoAsset !== null ? [videoAsset] : [])
  const hasMaterial = submittingGroup.length > 0
  const uploadingInGroup = submittingGroup.some(asset => asset.status === 'uploading')

  /** 本次提交的业务输入（键由任务机生成；Host 投影口径：trim 裁剪 + 映射）。 */
  const buildTaskInput = (): TaskSubmitInput => ({
    mediaType: mediaTab,
    ...(theme.trim() !== '' ? { theme: theme.trim() } : {}),
    ...(direction.trim() !== '' ? { direction: direction.trim() } : {}),
    ...(refNote.trim() !== '' ? { refNote: refNote.trim() } : {}),
    ...(refAccount.trim() !== '' ? { refAccount: refAccount.trim() } : {}),
    ...(mediaTab === 'images'
      ? { imageUrls: submittingGroup.map(asset => asset.url).filter((url): url is string => url !== null) }
      : { videoUrl: videoAsset?.url ?? '', videoUnderstanding: understandVideo }),
  })

  const onSubmit = async (): Promise<void> => {
    if (submitLockRef.current || busy || processing) return
    // 未决意图不新建：原任务可能已创建，右栏提供核对/另做一次入口。
    if (taskMachine.get().pending !== null) return
    // 拦截范围 = 本次提交所用素材组（当前 tab 对应的 images/video），不跨 tab 拦截。
    if (!hasMaterial) return
    if (uploadingInGroup) {
      setUploadError(t('material.uploadingBlock'))
      return
    }
    // url 齐全校验：failed/无 url 的素材不允许进入创建任务。
    if (submittingGroup.some(asset => asset.status !== 'uploaded' || asset.url === null)) {
      setUploadError(t('material.uploadFailed'))
      return
    }
    setUploadError('')
    // 同步锁：键与快照由任务机在 submit 同步段冻结，同一事件循环的第二次
    // 点击被意图挡下，不只依赖本次渲染后的 busy。
    submitLockRef.current = true
    setBusy(true)
    try {
      await taskMachine.submit(buildTaskInput())
    } finally {
      submitLockRef.current = false
      setBusy(false)
    }
  }

  const cancelCurrent = async (): Promise<void> => {
    if (busy || !canCancel) return
    setConfirmingCancel(false)
    setBusy(true)
    try {
      // 取消复用任务实例保存的原幂等键；回执由任务机校验（cancel_requested 展示
      // 「正在取消」并恢复查询，仅服务端真实 cancelled 才落已取消）。
      await taskMachine.requestCancel()
    } finally {
      setBusy(false)
    }
  }

  // 重新生成：覆盖前确认（已定案），以当前表单内容重新创建任务（明确新意图，
  // 任务机分配新键；旧终态任务保留展示直至新回执接管）。
  const onRegenerate = async (): Promise<void> => {
    if (busy || processing) return
    setConfirmingRegen(false)
    await onSubmit()
  }

  const onCopyAll = async (): Promise<void> => {
    if (edited === null) return
    let ok = false
    try {
      await navigator.clipboard.writeText(composeFullText(edited))
      ok = true
    } catch {
      ok = false
    }
    setCopyState(ok ? 'copied' : 'failed')
    window.setTimeout(() => { setCopyState('') }, 2000)
  }

  const assetThumb = (asset: UploadAsset): ReactNode => (
    <figure className={css.thumb} key={asset.id}>
      <img className={css.thumbMedia} src={asset.localPreviewUrl} alt={asset.name} />
      {asset.kind === 'video' && <span className={css.thumbVideoBadge}>{t('material.videoBadge')}</span>}
      {asset.status === 'failed' && <div className={css.thumbError} role='alert'>{t('material.uploadFailed')}</div>}
      {asset.status === 'uploading' && (
        <div className={css.thumbProgress}>
          <span className={css.progressText}>
            <span>{asset.progress}%{asset.attempt > 0 ? ` · ${t('material.retrying')}` : ''}</span>
            {asset.bytesTotal > 0 && (
              <span>{t('material.uploadedBytes', { written: formatBytes(asset.bytesWritten) || '0 B', total: formatBytes(asset.bytesTotal) })}</span>
            )}
          </span>
          <span className={css.progressTrack}>
            <span className={css.progressFill} style={{ width: `${asset.progress}%` }} />
          </span>
        </div>
      )}
      <button
        type='button'
        className={css.thumbRemove}
        aria-label={t('material.remove')}
        onClick={() => { removeAsset(asset) }}
      >
        ×
      </button>
    </figure>
  )

  const left = (
    <div className={css.leftColumn}>
      <section className={css.section} aria-label={t('material.title')}>
        <h2 className={css.sectionTitle}>{t('material.title')}</h2>
        <div className={css.mediaTabs}>
          <SegmentedControl
            id='xhs-material-tab'
            value={mediaTab}
            label={t('material.title')}
            options={[
              { value: 'images', label: t('material.tab.images') },
              { value: 'video', label: t('material.tab.video') },
            ]}
            onChange={next => {
              // 切 tab 清文案方向（旧口径：图片/视频互切重置方向）。
              if (next !== mediaTab) setDirection('')
              setMediaTab(next)
            }}
          />
        </div>
        <div className={css.mediaGrid}>
          {mediaTab === 'images'
            ? (
                <>
                  {imageAssets.map(assetThumb)}
                  {imageAssets.length < MAX_IMAGES && (
                    <button
                      type='button'
                      className={css.addField}
                      aria-label={t('material.addImage')}
                      onClick={() => { void pickAndUpload('image') }}
                    >
                      +
                    </button>
                  )}
                </>
              )
            : (
                videoAsset !== null
                  ? assetThumb(videoAsset)
                  : (
                      <button
                        type='button'
                        className={css.addField}
                        aria-label={t('material.addVideo')}
                        onClick={() => { void pickAndUpload('video') }}
                      >
                        +
                      </button>
                    )
              )}
        </div>
        <input
          ref={imageInputRef}
          type='file'
          accept='image/*'
          multiple
          hidden
          aria-hidden='true'
          onChange={event => {
            void onFilesChosen('image', event.target.files)
            event.target.value = ''
          }}
        />
        <input
          ref={videoInputRef}
          type='file'
          accept='video/*'
          hidden
          aria-hidden='true'
          onChange={event => {
            void onFilesChosen('video', event.target.files)
            event.target.value = ''
          }}
        />
        {mediaTab === 'images' && <p className={css.hint}>{t('material.imageHint', { count: imageAssets.length })}</p>}
        {uploadError !== '' && <p className={css.errorText} role='alert'>{uploadError}</p>}
        {mediaTab === 'video' && (
          <div className={css.fieldRow}>
            <Switch
              checked={understandVideo}
              label={t('material.understandVideo')}
              onChange={setUnderstandVideo}
            />
            <p className={css.switchHint}>
              {understandVideo ? t('material.understandVideoHintOn') : t('material.understandVideoHintOff')}
            </p>
          </div>
        )}
        <div className={css.fieldRow}>
          <label className={css.fieldLabel} htmlFor='xhs-theme'>{t('material.theme')}</label>
          <Input
            id='xhs-theme'
            type='text'
            value={theme}
            maxLength={500}
            placeholder={t('material.themePlaceholder')}
            aria-label={t('material.theme')}
            onChange={event => { setTheme(event.target.value) }}
          />
        </div>
        <div className={css.fieldRow}>
          <label className={css.fieldLabel} htmlFor='xhs-direction'>{t('material.direction')}</label>
          <Input
            id='xhs-direction'
            type='text'
            value={direction}
            maxLength={500}
            placeholder={t('material.directionPlaceholder')}
            aria-label={t('material.direction')}
            onChange={event => { setDirection(event.target.value) }}
          />
        </div>
      </section>
      <section className={css.section} aria-label={t('reference.title')}>
        <h2 className={css.sectionTitle}>{t('reference.title')}</h2>
        <div className={css.fieldRow}>
          <label className={css.fieldLabel} htmlFor='xhs-ref-note'>{t('reference.note')}</label>
          <Input
            id='xhs-ref-note'
            type='text'
            value={refNote}
            maxLength={2048}
            placeholder={t('reference.notePlaceholder')}
            aria-label={t('reference.note')}
            onChange={event => { setRefNote(event.target.value) }}
          />
        </div>
        <div className={css.fieldRow}>
          <label className={css.fieldLabel} htmlFor='xhs-ref-account'>{t('reference.account')}</label>
          <Input
            id='xhs-ref-account'
            type='text'
            value={refAccount}
            maxLength={200}
            placeholder={t('reference.accountPlaceholder')}
            aria-label={t('reference.account')}
            onChange={event => { setRefAccount(event.target.value) }}
          />
        </div>
      </section>
      <div className={css.actionRow}>
        {/* 素材组内 uploading 时按钮可点但置灰并提示（旧 aria-disabled 口径，不阻断点击）。 */}
        <Button
          variant='primary'
          className={uploadingInGroup ? css.submitWait : undefined}
          aria-disabled={uploadingInGroup || pending !== null || !hasMaterial || undefined}
          disabled={busy || processing || pending !== null || (!hasMaterial && !uploadingInGroup)}
          onClick={() => { void onSubmit() }}
        >
          {busy || processing || pendingAwaiting ? t('action.submitting') : t('action.submit')}
        </Button>
        <Button
          variant='ghost'
          disabled={!canCancel || busy}
          onClick={() => { setConfirmingCancel(true) }}
        >
          {t('action.cancelTask')}
        </Button>
      </div>
    </div>
  )

  const hintForFailure = taskStatus === 'failed' && failure !== null ? failureHint(failure.errorCode, failure.errorMessage, t) : ''

  let right: ReactNode
  if (taskStatus === 'succeeded' && versions !== null && versions.length > 0 && edited !== null) {
    right = (
      <>
        {/* key 随任务切换：重新生成后重置编辑卡内部状态（正文模式/标签草稿）。 */}
        <EditableResult
          key={edited.taskId}
          version={versions[0] as TaskVersion}
          edited={edited}
          onEditedChange={next => { setEdited({ ...next, saved: false }) }}
          t={t}
        />
        <div className={css.resultActions}>
          {/* 对齐旧版：重新生成/复制全文描边按钮，保存编辑黑色实心。 */}
          <Button
            variant='outline'
            disabled={busy || !hasMaterial || uploadingInGroup}
            aria-disabled={uploadingInGroup || undefined}
            onClick={() => { setConfirmingRegen(true) }}
          >
            {t('action.regenerate')}
          </Button>
          <Button variant='outline' onClick={() => { void onCopyAll() }}>
            {copyState === 'copied' ? t('action.copiedAll') : copyState === 'failed' ? t('action.copyAllFailed') : t('action.copyAll')}
          </Button>
          <Button variant='primary' onClick={() => { setEdited({ ...edited, saved: true }) }}>
            {edited.saved ? t('action.savedEdit') : t('action.saveEdit')}
          </Button>
        </div>
        {/* 发布面板（发布降级版）：按当前素材类型直达图文/视频发布页。 */}
        <PublishPanel accounts={publishAccounts} target={mediaTab === 'video' ? 'video' : 'image'} t={t} />
      </>
    )
  } else if (pendingAwaiting) {
    // 请求待响应：键与快照已冻结，切页后回执照常接纳。
    right = (
      <div className={css.stateBlock} role='status'>
        <p>{t('action.submitting')}</p>
      </div>
    )
  } else if (pendingUnclear) {
    // 回执不明：原任务可能已创建；重试同键同参（不重新上传），另做一次由
    // 用户明确选择（作废在途回执后重新提交才分配新键）。
    right = (
      <div className={css.stateBlock} role='alert'>
        <p className={css.stateErrorText}>{machineErrorText(error, t) !== '' ? machineErrorText(error, t) : t('error.default')}</p>
        {error === 'createConflict'
          ? <p className={css.hint}>{t('result.conflictHint')}</p>
          : <p className={css.hint}>{t('result.pendingHint')}</p>}
        <div className={css.resultActions}>
          {pendingRetryable && (
            <Button variant='outline' onClick={() => { void taskMachine.retryCreate() }}>
              {t('action.retryCreate')}
            </Button>
          )}
          <Button variant='outline' onClick={() => { taskMachine.abandonPending() }}>
            {t('action.startOver')}
          </Button>
        </div>
      </div>
    )
  } else if (taskStatus === 'succeeded' && versions === null && error !== 'createFailed') {
    // 生成成功但结果未读到：只重读结果，不重新生成。明确拒绝（上一单重新生成
    // 被服务端明确拒绝）不进本分支：拒绝文案优先展示，不停留「读取中」。
    right = (
      <div className={css.stateBlock} role={error === 'resultFailed' ? 'alert' : 'status'}>
        <p className={css.stateErrorText}>{error === 'resultFailed' ? machineErrorText(error, t) : t('result.reading')}</p>
        {error === 'resultFailed' && <p className={css.hint}>{t('result.rereadHint')}</p>}
        {error === 'resultFailed' && (
          <div className={css.resultActions}>
            <Button variant='outline' onClick={() => { void taskMachine.reloadResult() }}>
              {t('action.rereadResult')}
            </Button>
          </div>
        )}
      </div>
    )
  } else if (error !== '') {
    const machineText = machineErrorText(error, t)
    right = (
      <div className={css.stateBlock} role='alert'>
        <p className={css.stateErrorText}>{machineText !== '' ? machineText : t('error.default')}</p>
        {/* 服务端明确拒绝：展示稳定码可行动文案（不说已经创建）。 */}
        {error === 'createFailed' && reason !== '' && <p>{reasonText(reason, t)}</p>}
        {hintForFailure !== '' && <p>{hintForFailure}</p>}
        {taskStatus === 'failed' && failure !== null && failure.step !== '' && (
          <p className={css.stepLine}>{t('result.failedStep')} · {stepLabel(failure.step, t)}</p>
        )}
        <p className={css.hint}>{t('result.failedHint')}</p>
      </div>
    )
  } else if (processing) {
    right = (
      <div className={css.stateBlock} role='status'>
        <p>{cancelling ? t('result.cancelling') : t('result.processing')}</p>
        {task?.currentStep !== undefined && task.currentStep !== '' && (
          <p className={css.stepLine}>{t('result.stepLabel')} · {stepLabel(task.currentStep, t)}</p>
        )}
      </div>
    )
  } else {
    right = (
      <div className={css.stateBlock} role='status'>
        <p>{t('result.empty')}</p>
      </div>
    )
  }

  return (
    <div className={css.rewriteLayout}>
      {left}
      <div className={css.rightColumn} aria-label={t('result.title')}>
        <h2 className={css.rightTitle}>{t('result.title')}</h2>
        {right}
      </div>
      <Modal
        open={confirmingCancel}
        onClose={() => { setConfirmingCancel(false) }}
        title={t('action.cancelTask')}
        closeLabel={t('action.confirmNo')}
      >
        <p className={css.confirmText}>{t('action.cancelConfirm')}</p>
        <div className={css.actionRow}>
          <Button variant='primary' onClick={() => { void cancelCurrent() }}>{t('action.confirmYes')}</Button>
          <Button variant='ghost' onClick={() => { setConfirmingCancel(false) }}>{t('action.confirmNo')}</Button>
        </div>
      </Modal>
      <Modal
        open={confirmingRegen}
        onClose={() => { setConfirmingRegen(false) }}
        title={t('action.regenerate')}
        closeLabel={t('action.confirmNo')}
      >
        <p className={css.confirmText}>{t('action.regenerateConfirm')}</p>
        <div className={css.actionRow}>
          <Button variant='primary' onClick={() => { void onRegenerate() }}>{t('action.confirmYes')}</Button>
          <Button variant='ghost' onClick={() => { setConfirmingRegen(false) }}>{t('action.confirmNo')}</Button>
        </div>
      </Modal>
    </div>
  )
}
