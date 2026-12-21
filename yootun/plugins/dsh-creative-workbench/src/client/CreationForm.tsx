/**
 * 创作台表单（画板 A/F 右栏；§1.3 最短操作、§1.4 模型与高级项）：参考条
 * （{@linkcode ReferenceStrip} 受控接入，可选无星标）、提示词（必填星标 +
 * aria-required，UX-05——上传区在提示词之前，键盘顺序与视觉顺序一致；
 * {@linkcode PromptEditor} 承载键入与 @ 引用参考图的行内标签）、
 * 模型、比例、分辨率、数量单选组与「更多设置」折叠。表单保持纯展示：值与
 * 动作全部来自注册周期 store 的控制器（{@linkcode CreativeWorkbenchActions}）。
 * 约束呈现——
 *
 * - 只有一个可选项的选择器不渲染（§1.1）：单模型显示只读名称，单输出格式 /
 *   背景 / 优化模式的高级选择器整行隐藏。
 * - 透明与 JPEG 不组合：透明时禁选 JPEG，且模型要求参考图时给可见提示。
 * - 提交禁用给可见原因：空白是初态自然禁用（画板 F）；超限、参考图解析中 /
 *   删除失败、失效参考标签、创建关闭、进行中的 run 各有文案。阻断判定用
 *   store 快照的 `submitBlockReason`（提交守卫的同一状态源投影），按钮状态
 *   与守卫一致。
 * - 费用提示常驻按钮旁（§1.3.1）；失败就地呈现并保留全部输入。
 * - `focusToken` 变化时由编辑器聚焦提示词（复用参数 / 继续创作回填后，
 *   §1.3.6）；此处只复位模型切换说明。
 * @module
 */
import { useId, useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  CreativeBootstrap,
  CreativeRatio,
  ImageBackground,
  ImageOptimizeMode,
  ImageOutputFormat,
  ImageResolution,
} from './schema.ts'
import type { CreativeSlotCount } from './schema.ts'
import { failureMessageOf } from './flows.ts'
import type { CreativeLocaleKey, Translate } from './locales.ts'
import type { RefTranslate } from './reference-locales.ts'
import { ReferenceStrip } from './ReferenceStrip.tsx'
import type {
  CreativePromptSegment,
  CreativeRefDraftState,
  CreativeSubmitBlockReason,
  CreativeSubmitState,
  CreativeWorkbenchActions,
} from './creative-store.ts'
import { PromptEditor } from './PromptEditor.tsx'
import css from './workbench.module.css'

export interface CreationFormProps {
  /** 页面 translate（键集含页面词典；提示词与状态文案）。 */
  t: Translate
  /** 参考条单元 translate（键集含 ref.*；接线方传合并后的 translate）。 */
  refT: RefTranslate
  bootstrap: CreativeBootstrap
  draft: CreativeDraftShape
  submit: CreativeSubmitState
  /** 参考草稿投影（store 派生；与提交守卫同一判定源）。 */
  refs: CreativeRefDraftState
  /** 新建生成的阻断原因（store 快照的同一状态源投影；`null` = 可提交）。 */
  submitBlockReason: CreativeSubmitBlockReason | null
  /** 保存重试在途集合之外的动作面（含参考动作与提交）。 */
  actions: CreativeWorkbenchActions
  /** 打开图库参考选择弹层（页面级弹层，不在表单内实现）。 */
  onGalleryPick(): void
  /** 变化时聚焦提示词（回填草稿后的焦点引导；值本身无语义）。 */
  focusToken: number
}

/** 草稿投影（creative-store 的 CreativeDraft 结构面；避免再导出整包类型）。 */
interface CreativeDraftShape {
  prompt: string
  promptSegments: readonly CreativePromptSegment[]
  modelId: string
  ratio: CreativeRatio | null
  resolution: ImageResolution
  count: CreativeSlotCount
  format: ImageOutputFormat
  background: ImageBackground
  optimize: ImageOptimizeMode
  advancedOpen: boolean
}

/**
 * Render the creation form card.
 * @param props - the controlled props documented on {@linkcode CreationFormProps}.
 * @returns the form element.
 */
export function CreationForm(props: CreationFormProps): ReactNode {
  const { t, refT, bootstrap, draft, submit, refs, submitBlockReason, actions, onGalleryPick, focusToken } = props
  const idBase = useId()
  const promptId = `${idBase}-prompt`
  const promptLabelId = `${idBase}-prompt-label`
  const promptHintId = `${idBase}-prompt-hint`
  const countName = `${idBase}-count`
  const [modelChange, setModelChange] = useState<Pick<CreativeDraftShape, 'modelId' | 'resolution' | 'format' | 'background' | 'optimize' | 'count'> | null>(null)
  useEffect(() => {
    // 聚焦由提示词编辑器承担（回填路径，初挂载不抢焦点）；这里只复位模型
    // 切换说明。
    setModelChange(null)
  }, [focusToken])
  const model = bootstrap.models.find(option => option.modelId === draft.modelId)
  /** 模型级上限与部署上限取小：参考图与单次张数都按当前所选模型收敛。 */
  const modelMaxReferences = Math.min(model?.maxReferences ?? bootstrap.limits.maxReferences, bootstrap.limits.maxReferences)
  const modelMaxCount = Math.min(model?.maxCount ?? bootstrap.limits.maxCount, bootstrap.limits.maxCount)
  // 以实际落地的参数说明模型切换结果，默认值仍由 store 决定。
  const resets: string[] = []
  if (modelChange?.modelId === draft.modelId && model !== undefined) {
    if (!model.sizeTiers.includes(modelChange.resolution)) resets.push(`${t('form.resolution')} ${modelChange.resolution} → ${draft.resolution}`)
    if (!model.outputFormats.includes(modelChange.format)) resets.push(t('form.format'))
    if (!model.backgrounds.includes(modelChange.background)) resets.push(t('form.background'))
    if (!model.optimizeModes.includes(modelChange.optimize)) resets.push(t('form.optimize'))
    if (modelChange.count !== draft.count) resets.push(`${t('form.count')} ${modelChange.count} → ${draft.count}`)
  }
  const codepoints = [...draft.prompt].length
  const overLimit = codepoints > bootstrap.limits.promptMaxCodepoints
  const creationClosed = !bootstrap.limits.creationEnabled
  const noModel = model === undefined
  // 在途（pending/verifying）、结果未确认、参考未就绪与进行中的 run 全部走
  // store 快照的同一状态源投影（`submitBlockReason`）；store 提交守卫按同一
  // 派生复核，按钮禁用态与守卫一致（含 run 未完成跟踪的静默拒绝反例）。
  const inFlight = submit.kind === 'pending' || submit.kind === 'verifying'
  const unverified = submit.kind === 'unverified'
  const canSubmit = submitBlockReason === null && !overLimit && !creationClosed && !noModel
    && draft.prompt.trim() !== ''
  const trackingBlocked = submitBlockReason === 'tracking'
  const refsOverLimit = submitBlockReason === 'refsOverLimit'
  const stalePromptRefs = submitBlockReason === 'stalePromptRefs'
  const hasReadyRefs = refs.items.some(item => item.phase === 'ready')
  return (
    <form className={css.formCard} onSubmit={event => { event.preventDefault(); actions.submit() }}>
      {/* UX-05：参考图上传区（可选，无星标）在提示词之前——虚线投放区、点击、
          拖放、粘贴与图库选择四入口同序；键盘顺序随 DOM 与视觉顺序一致。 */}
      <ReferenceStrip
        t={refT}
        items={refs.items}
        maxReferences={modelMaxReferences}
        onClear={actions.resetReferences}
        result={refs.lastResult}
        blockReason={refs.blockReason}
        onAddFiles={actions.addReferenceFiles}
        onGalleryPick={onGalleryPick}
        onRemove={actions.removeReference}
        onMove={actions.moveReference}
      />

      <div className={css.field}>
        <div className={css.fieldHead}>
          <label
            className={css.fieldLabel}
            id={promptLabelId}
            htmlFor={promptId}
            onClick={() => {
              // contenteditable 编辑面不是 labelable 元素，点击 label 的聚焦
              // 由这里显式承接（保持与 textarea 时代一致的点击行为）。
              document.getElementById(promptId)?.focus()
            }}
          >
            {t('form.prompt')}
            {/* 必填星标只是装饰：无障碍必填语义由编辑器的 aria-required 承载。 */}
            <span className={css.requiredMark} aria-hidden='true'>*</span>
          </label>
          <span className={overLimit ? css.countDanger : css.countText}>
            {t('form.promptCount', { count: codepoints, max: bootstrap.limits.promptMaxCodepoints })}
          </span>
        </div>
        <PromptEditor
          editorId={promptId}
          refT={refT}
          segments={draft.promptSegments}
          refItems={refs.items}
          onChange={actions.setPromptSegments}
          onSubmit={actions.submit}
          onDropReferences={actions.addReferencesForPromptDrop}
          placeholder={t('form.promptPlaceholder')}
          labelledById={promptLabelId}
          describedById={hasReadyRefs ? promptHintId : undefined}
          required
          focusToken={focusToken}
        />
        {hasReadyRefs && (
          <p id={promptHintId} className={css.promptRefHint}>
            {t('form.promptRefHint')}
          </p>
        )}
        {overLimit && (
          <p className={css.fieldDanger} role='alert'>
            {t('form.promptTooLong', { max: bootstrap.limits.promptMaxCodepoints })}
          </p>
        )}
      </div>

      <div className={css.field}>
        <span className={css.fieldLabel} id={`${idBase}-model-label`}>{t('form.model')}</span>
        {model === undefined
          ? <p className={css.modelUnavailable}>{t('form.modelUnavailable')}</p>
          : bootstrap.models.length > 1
            ? (
                <select
                  className={css.selectField}
                  aria-labelledby={`${idBase}-model-label`}
                  value={draft.modelId}
                  onChange={event => {
                    const modelId = event.target.value
                    const { resolution, format, background, optimize, count } = draft
                    setModelChange({ modelId, resolution, format, background, optimize, count })
                    actions.setModel(modelId)
                  }}
                >
                  {bootstrap.models.map(option => (
                    <option key={option.modelId} value={option.modelId}>{option.displayName}</option>
                  ))}
                </select>
              )
            : <p className={css.modelSolo}>{model.displayName}</p>}
        {resets.length > 0 && (
          <p className={css.fieldHint} role='status'>
            {t('form.modelResets', { fields: resets.join(' · ') })}
          </p>
        )}
      </div>

      <div className={css.fieldPair}>
        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${idBase}-ratio`}>{t('form.ratio')}</label>
          <select
            id={`${idBase}-ratio`}
            className={css.selectField}
            value={draft.ratio ?? ''}
            onChange={event => { actions.setRatio(event.target.value === '' ? null : event.target.value as CreativeRatio) }}
          >
            <option value=''>{t('form.ratioAuto')}</option>
            {bootstrap.defaults.ratios.map(ratio => (
              <option key={ratio} value={ratio}>{ratio}</option>
            ))}
          </select>
        </div>
        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${idBase}-resolution`}>{t('form.resolution')}</label>
          <select
            id={`${idBase}-resolution`}
            className={css.selectField}
            value={draft.resolution}
            disabled={model === undefined}
            onChange={event => { setModelChange(null); actions.setResolution(event.target.value as ImageResolution) }}
          >
            {(model?.sizeTiers ?? []).map(tier => (
              <option key={tier} value={tier}>{tier}</option>
            ))}
          </select>
        </div>
      </div>

      <fieldset className={css.countGroup}>
        <legend className={css.fieldLabel}>{t('form.count')}</legend>
        <div className={css.countRow}>
          {countOptionsOf(modelMaxCount).map(value => (
            <label key={value} className={css.countOption} data-checked={draft.count === value || undefined}>
              <input
                type='radio'
                name={countName}
                value={value}
                checked={draft.count === value}
                onChange={() => { actions.setCount(value) }}
              />
              <span aria-hidden='true'>{String(value)}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className={css.advancedRow}>
        <button
          type='button'
          className={css.advancedToggle}
          aria-expanded={draft.advancedOpen}
          onClick={() => { actions.toggleAdvanced() }}
        >
          <span className={css.advancedCaret} data-open={draft.advancedOpen || undefined} aria-hidden='true'>▶</span>
          {t('form.advanced')}
        </button>
        {draft.advancedOpen && model !== undefined && (
          <div className={css.advancedPanel}>
            {model.outputFormats.length > 1 && (
              <SelectField
                id={`${idBase}-format`}
                label={t('form.format')}
                value={draft.format}
                onChange={value => { actions.setFormat(value as ImageOutputFormat) }}
                options={model.outputFormats.map(format => ({
                  value: format,
                  label: format === 'png' ? 'PNG' : 'JPEG',
                  // 透明与 JPEG 不组合（§1.4）：透明时禁选 JPEG。
                  disabled: format === 'jpeg' && draft.background === 'transparent',
                }))}
              />
            )}
            {model.backgrounds.length > 1 && (
              <SelectField
                id={`${idBase}-background`}
                label={t('form.background')}
                value={draft.background}
                onChange={value => { actions.setBackground(value as ImageBackground) }}
                options={model.backgrounds.map(background => ({
                  value: background,
                  label: background === 'auto'
                    ? t('form.backgroundAuto')
                    : background === 'opaque' ? t('form.backgroundOpaque') : t('form.backgroundTransparent'),
                  disabled: false,
                }))}
              />
            )}
            {model.optimizeModes.length > 1 && (
              <SelectField
                id={`${idBase}-optimize`}
                label={t('form.optimize')}
                value={draft.optimize}
                onChange={value => { actions.setOptimize(value as ImageOptimizeMode) }}
                options={model.optimizeModes.map(mode => ({
                  value: mode,
                  label: mode === 'standard' ? t('form.optimizeStandard') : t('form.optimizeFast'),
                  disabled: false,
                }))}
              />
            )}
            {draft.background === 'transparent' && model.transparentBackgroundReferenceImages !== null && (
              <p className={css.fieldHint} role='status'>
                {t('form.transparentNeedsRefs', { count: model.transparentBackgroundReferenceImages })}
              </p>
            )}
          </div>
        )}
      </div>

      {submit.kind === 'failed' && (
        <p className={css.formError} role='alert'>{failureMessageOf(submit.failure, t)}</p>
      )}
      {refsOverLimit && (
        <p className={css.formWarn} role='alert'>{t('confirm.blockedRefsOverLimit')}</p>
      )}
      {stalePromptRefs && (
        <p className={css.formWarn} role='alert'>{t('confirm.blockedStalePromptRefs')}</p>
      )}
      {unverified && (
        <div className={css.unverifiedRow} role='alert'>
          <p className={css.formWarn}>{t('preview.unverified')}</p>
          <Button variant='outline' size='sm' onClick={() => { actions.verify() }}>{t('action.verify')}</Button>
        </div>
      )}
      {creationClosed && <p className={css.formHint}>{t('create.disabled')}</p>}
      {trackingBlocked && <p className={css.formHint} role='status'>{t('form.blockedTracking')}</p>}
      <p className={css.costNotice}>{t('form.costNotice')}</p>
      <Button
        variant='primary'
        className={css.submitButton}
        disabled={!canSubmit}
        onClick={() => { actions.submit() }}
      >
        {inFlight ? t('action.generating') : t('action.generate', { count: draft.count })}
      </Button>
    </form>
  )
}

/** 高级项的行内选择器（label + select）。 */
function SelectField(props: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  options: readonly { value: string; label: string; disabled: boolean }[]
}): ReactNode {
  return (
    <div className={css.field}>
      <label className={css.fieldLabel} htmlFor={props.id}>{props.label}</label>
      <select
        id={props.id}
        className={css.selectField}
        value={props.value}
        onChange={event => { props.onChange(event.target.value) }}
      >
        {props.options.map(option => (
          <option key={option.value} value={option.value} disabled={option.disabled || undefined}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

/** 数量单选的协议域：1 起且不超过模型级与部署上限的较小值（GPT 或批量关闭只有 1）。 */
function countOptionsOf(maxCount: number): readonly CreativeSlotCount[] {
  return maxCount >= 4 ? [1, 2, 3, 4] : [1]
}

/** 供页面组合 t 键集的窄化别名（仅文档用途，保持与 locale 键集一致）。 */
export type { CreativeLocaleKey }
