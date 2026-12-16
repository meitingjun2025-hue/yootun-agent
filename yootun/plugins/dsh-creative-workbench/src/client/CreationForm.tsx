/**
 * 创作台表单（画板 A/F 右栏；§1.3 最短操作、§1.4 模型与高级项）：提示词、
 * 参考图空态、模型、比例、分辨率、数量单选组与「更多设置」折叠。表单保持
 * 纯展示：值与动作全部来自 {@linkcode CreativeController}。约束呈现——
 *
 * - 只有一个可选项的选择器不渲染（§1.1）：单模型显示只读名称，单输出格式 /
 *   背景 / 优化模式的高级选择器整行隐藏。
 * - 透明与 JPEG 不组合：透明时禁选 JPEG，且模型要求参考图时给可见提示。
 * - 提交禁用给可见原因：空白是初态自然禁用（画板 F），超限与创建关闭有文案。
 * - 费用提示常驻按钮旁（§1.3.1）；失败就地呈现并保留全部输入。
 * @module
 */
import { useId, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  CreativeBootstrap,
  CreativeRatio,
  CreativeSlotCount,
  ImageBackground,
  ImageOptimizeMode,
  ImageOutputFormat,
  ImageResolution,
} from './schema.ts'
import { failureMessageOf } from './flows.ts'
import type { Translate } from './locales.ts'
import type { CreativeController, CreativeDraft, CreativeSubmitState } from './use-creative.ts'
import css from './workbench.module.css'

export interface CreationFormProps {
  t: Translate
  bootstrap: CreativeBootstrap
  draft: CreativeDraft
  submit: CreativeSubmitState
  actions: CreativeController['actions']
}

/**
 * Render the creation form card.
 * @param props.t - page translate helper.
 * @param props.bootstrap - the loaded bootstrap projection.
 * @param props.draft - the in-memory draft.
 * @param props.submit - the submission state.
 * @param props.actions - the controller actions.
 * @returns the form element.
 */
export function CreationForm(props: CreationFormProps): ReactNode {
  const { t, bootstrap, draft, submit, actions } = props
  const idBase = useId()
  const promptId = `${idBase}-prompt`
  const countName = `${idBase}-count`
  const model = bootstrap.models.find(option => option.modelId === draft.modelId)
  const codepoints = [...draft.prompt].length
  const overLimit = codepoints > bootstrap.limits.promptMaxCodepoints
  const creationClosed = !bootstrap.limits.creationEnabled
  const noModel = model === undefined
  // pending 与 verifying（响应丢失核查中）同属在途；unverified 是结果未知态，
  // 禁止直接重新生成（先核实），二者都禁用主按钮。
  const inFlight = submit.kind === 'pending' || submit.kind === 'verifying'
  const unverified = submit.kind === 'unverified'
  // 参考图解析中、规格组合冲突等禁用项由 A 单元接入；首屏除超限、无模型与
  // 部署关闭外只要求非空提示词。
  const canSubmit = !inFlight && !unverified && !overLimit && !creationClosed && !noModel && draft.prompt.trim() !== ''
  return (
    <form className={css.formCard} onSubmit={event => { event.preventDefault(); actions.submit() }}>
      <div className={css.field}>
        <div className={css.fieldHead}>
          <label className={css.fieldLabel} htmlFor={promptId}>{t('form.prompt')}</label>
          <span className={overLimit ? css.countDanger : css.countText}>
            {t('form.promptCount', { count: codepoints, max: bootstrap.limits.promptMaxCodepoints })}
          </span>
        </div>
        <textarea
          id={promptId}
          className={css.promptTextarea}
          value={draft.prompt}
          placeholder={t('form.promptPlaceholder')}
          rows={4}
          onChange={event => { actions.setPrompt(event.target.value) }}
          onKeyDown={event => {
            // Ctrl/Cmd+Enter 与主按钮走同一入口；输入法合成中不触发（§1.3.2）。
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              actions.submit()
            }
          }}
        />
        {overLimit && (
          <p className={css.fieldDanger} role='alert'>
            {t('form.promptTooLong', { max: bootstrap.limits.promptMaxCodepoints })}
          </p>
        )}
      </div>

      <div className={css.field}>
        <div className={css.fieldHead}>
          <span className={css.fieldLabel}>{t('form.references')}</span>
          <span className={css.countText}>
            {t('form.referencesCount', { count: 0, max: bootstrap.limits.maxReferences })}
          </span>
          <button
            type='button'
            className={css.galleryPick}
            disabled
            title={t('form.referencesLater')}
          >
            {t('form.galleryPick')}
          </button>
        </div>
        <div className={css.referencesEmpty} aria-hidden='true'>
          <span className={css.referencesEmptyIcon}>+</span>
          <span className={css.referencesEmptyText}>{t('form.referencesEmpty')}</span>
        </div>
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
                  onChange={event => { actions.setModel(event.target.value) }}
                >
                  {bootstrap.models.map(option => (
                    <option key={option.modelId} value={option.modelId}>{option.displayName}</option>
                  ))}
                </select>
              )
            : <p className={css.modelSolo}>{model.displayName}</p>}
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
            onChange={event => { actions.setResolution(event.target.value as ImageResolution) }}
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
          {countOptionsOf(bootstrap.limits.maxCount).map(value => (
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
      {unverified && (
        <div className={css.unverifiedRow} role='alert'>
          <p className={css.formWarn}>{t('preview.unverified')}</p>
          <Button variant='outline' size='sm' onClick={() => { actions.verify() }}>{t('action.verify')}</Button>
        </div>
      )}
      {creationClosed && <p className={css.formHint}>{t('create.disabled')}</p>}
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

/** 数量单选的协议域：1 起且不超过部署 `maxCount`（批量关闭只有 1）。 */
function countOptionsOf(maxCount: 1 | 4): readonly CreativeSlotCount[] {
  return maxCount === 1 ? [1] : [1, 2, 3, 4]
}
