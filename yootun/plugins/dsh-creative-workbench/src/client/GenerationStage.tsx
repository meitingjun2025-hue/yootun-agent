/**
 * 创作台本次生成态舞台（实施单 `docs/1218/features/creative-workbench-generation-stage.md`、
 * `creative-workbench-narrow-viewport-unknown-states.md`）：从提交开始到保存
 * 落定之间，以及结果未确定 / 未受理终态下中央预览的唯一状态呈现——棋盘格台
 * 面铺满预览区可用宽高（与完成态画布同一配方、同样自动伸缩），进行态正中是
 * 蓝色星光图标与柔和浅蓝晕、终态是警示图标，单一状态文本与本次模型显示名；
 * 通栏底部信息栏承载本次提示词与本次参数（终态附过滤后的稳定诊断码），位置
 * 与完成态底栏一致。职责分界——
 *
 * - 纯受控呈现：信息由接线方按提交状态派生传入（{@linkcode GenerationStageInfo}）；
 *   延迟受理相位绑定提交时冻结的意图快照、受理后绑定 run 投影，组件不读草稿、
 *   不订阅 store，生成期间编辑表单不改变显示。
 * - 如实呈现：`submitting` 是未受理的提交在途（不出现任何「已生成」「已保
 *   存」表述）；`generating`/`saving` 是已受理的进行态；`unknown` 是结果未
 *   确定（可能已受理，附可理解的核实提示）；`rejected` 是确定未受理（按稳
 *   定码映射原因）。无假进度——不显示耗时、百分比或队列位置（§1.3.3）；整
 *   块 `role='status'` 单一状态文本，页面在舞台存在期间不再渲染其他状态行，
 *   无重复播报。
 * - 操作入口只在终态：进行态组件不渲染任何按钮，中央在生成期间没有可作用
 *   的上一张作品控件；`unknown`/`rejected` 经 `actions` 槽渲染接线方提供的
 *   动作（如本机移除空记录），组件不发起任何 Host 写操作。
 * - 诊断码只作展示：`diagnosticCode` 由接线方按稳定码过滤后传入（组件不再
 *   校验），不出现任何上游自由文本。
 * - 视觉：台面尺寸只由容器决定（不按请求比例出小卡片）；棋盘格与星晕只用
 *   官方 alias/static token（暗色随主题，与完成态画布同一明暗配方）；脉动
 *   动效仅在 `prefers-reduced-motion: no-preference` 下启用，且只在进行态。
 * @module
 */
import type { ReactNode } from 'react'
import { IconSparkleRegular, IconWarningTriangleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ImageOutputFormat, ImageResolution } from './schema.ts'
import type { WorkbenchTranslate } from './WorkbenchPage.tsx'
import css from './workbench.module.css'

/** 舞台的本次生成信息（接线方从冻结快照或受理 run 投影派生；字段为请求时
 * 值，与可变草稿无关）。 */
export interface GenerationStageInfo {
  /** 呈现相位：`submitting` 未受理在途；`generating` 受理后生成中；`saving`
   * 远端已成功、本机保存中；`unknown` 结果未确定；`rejected` 确定未受理。 */
  readonly phase: 'submitting' | 'generating' | 'saving' | 'unknown' | 'rejected'
  /** 本次完整提示词（冻结快照或受理投影；底部信息栏收纳显示）。 */
  readonly prompt: string
  /** 本次请求模型标识（经 bootstrap 档案解析为可读显示名）。 */
  readonly modelId: string
  /** 本次比例选择；`null` 为自动（仅用于参数行文案）。 */
  readonly ratio: string | null
  /** 本次分辨率档位。 */
  readonly resolution: ImageResolution
  /** 本次受理张数。 */
  readonly count: number
  /** 本次输出格式。 */
  readonly outputFormat: ImageOutputFormat
  /** `unknown`/`rejected` 的稳定诊断码（接线方按固定形状过滤；`null` 不显
   * 示该行）。进行态忽略。 */
  readonly diagnosticCode?: string | null | undefined
  /** `rejected` 按稳定码映射的未受理原因文案；缺省落通用未受理文案。 */
  readonly reasonText?: string | undefined
}

export interface GenerationStageProps {
  /** 页面合并词典 translate（舞台键随页面词典注册）。 */
  t: WorkbenchTranslate
  /** 本次生成信息（冻结快照或受理投影派生）。 */
  info: GenerationStageInfo
  /** bootstrap 的可显示模型档案（解析模型显示名；缺省或未命中显示 modelId）。 */
  models?: readonly { readonly modelId: string; readonly displayName: string }[] | undefined
  /** 终态动作槽（仅 `unknown`/`rejected` 渲染；内容与执行归接线方）。 */
  actions?: ReactNode | undefined
}

/**
 * Render the generation stage for one submission.
 * @param props.t - the merged-dictionary translate helper.
 * @param props.info - the frozen submission info to display.
 * @param props.models - model options for display-name resolution.
 * @param props.actions - terminal-state action slot (unknown/rejected only).
 * @returns the generation stage region element.
 */
export function GenerationStage(props: GenerationStageProps): ReactNode {
  const { t, info, models, actions } = props
  const modelLabel = models?.find(option => option.modelId === info.modelId)?.displayName ?? info.modelId
  const terminal = info.phase === 'unknown' || info.phase === 'rejected'
  const title = info.phase === 'submitting'
    ? t('preview.submitting')
    : info.phase === 'generating'
      ? t('preview.generating')
      : info.phase === 'saving'
        ? t('preview.saving')
        : info.phase === 'rejected'
          ? info.reasonText ?? t('preview.rejected')
          : t('preview.unknown')
  const ratioValue = info.ratio === null ? t('form.ratioAuto') : info.ratio
  const params = [
    `${t('form.ratio')} ${ratioValue}`,
    `${t('form.resolution')} ${info.resolution}`,
    t('stage.countValue', { count: info.count }),
    info.outputFormat.toUpperCase(),
  ].join(' · ')
  return (
    <div className={css.generationStage} data-testid='generation-stage' data-phase={info.phase} role='status'>
      <div className={css.stageBoard}>
        <span className={css.stageBadge} aria-hidden='true'>
          {terminal ? <IconWarningTriangleOutlineRegular size={28} /> : <IconSparkleRegular size={28} />}
        </span>
        <p className={css.stageTitle}>{title}</p>
        <p className={css.stageModel}>{modelLabel}</p>
        {terminal && actions !== undefined && <div className={css.stageActions}>{actions}</div>}
      </div>
      <div className={css.stageDetails}>
        {terminal && info.phase === 'unknown' && <p className={css.stageHint}>{t('preview.unknownHint')}</p>}
        <div className={css.stageDetailRow}>
          <span className={css.stageDetailLabel}>{t('stage.promptLabel')}</span>
          <p className={css.stagePrompt} data-testid='generation-stage-prompt'>{info.prompt}</p>
        </div>
        <div className={css.stageDetailRow}>
          <span className={css.stageDetailLabel}>{t('stage.paramsLabel')}</span>
          <p className={css.stageParams} data-testid='generation-stage-params'>{params}</p>
        </div>
        {terminal && info.diagnosticCode != null && (
          <div className={css.stageDetailRow}>
            <span className={css.stageDetailLabel}>{t('stage.diagnosticCode')}</span>
            <p className={css.stageParams} data-testid='generation-stage-code'>{info.diagnosticCode}</p>
          </div>
        )}
      </div>
    </div>
  )
}
