/**
 * 创作台本次生成态舞台（实施单 `docs/1218/features/creative-workbench-generation-stage.md`）：
 * 从提交开始到保存落定之间中央预览的唯一生成呈现——棋盘格台面铺满预览区可
 * 用宽高（与完成态画布同一配方、同样自动伸缩），正中是蓝色星光图标与柔和浅
 * 蓝晕、单一状态文本与本次模型显示名；通栏底部信息栏承载本次提示词与本次参
 * 数，位置与完成态底栏一致。职责分界——
 *
 * - 纯受控呈现：信息由接线方按提交状态派生传入（{@linkcode GenerationStageInfo}）；
 *   延迟受理相位绑定提交时冻结的意图快照、受理后绑定 run 投影，组件不读草稿、
 *   不订阅 store，生成期间编辑表单不改变显示。
 * - 如实呈现：`submitting` 是未受理的提交在途（不出现任何「已生成」「已保
 *   存」表述）；`generating`/`saving` 是已受理的进行态。无假进度——不显示耗
 *   时、百分比或队列位置（§1.3.3）；整块 `role='status'` 单一状态文本，页面
 *   在舞台存在期间不再渲染其他状态行，无重复播报。
 * - 无操作入口：组件不渲染任何按钮，中央在生成期间没有可作用的上一张作品
 *   控件；主动选历史、错误恢复与完成态画布由页面的其他呈现路径承担。
 * - 视觉：台面尺寸只由容器决定（不按请求比例出小卡片）；棋盘格与星晕只用
 *   官方 alias/static token（暗色随主题，与完成态画布同一明暗配方）；脉动
 *   动效仅在 `prefers-reduced-motion: no-preference` 下启用。
 * @module
 */
import type { ReactNode } from 'react'
import { IconSparkleRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ImageOutputFormat, ImageResolution } from './schema.ts'
import type { WorkbenchTranslate } from './WorkbenchPage.tsx'
import css from './workbench.module.css'

/** 舞台的本次生成信息（接线方从冻结快照或受理 run 投影派生；字段为请求时
 * 值，与可变草稿无关）。 */
export interface GenerationStageInfo {
  /** 呈现相位：`submitting` 未受理在途；`generating` 受理后生成中；`saving`
   * 远端已成功、本机保存中。 */
  readonly phase: 'submitting' | 'generating' | 'saving'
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
}

export interface GenerationStageProps {
  /** 页面合并词典 translate（舞台键随页面词典注册）。 */
  t: WorkbenchTranslate
  /** 本次生成信息（冻结快照或受理投影派生）。 */
  info: GenerationStageInfo
  /** bootstrap 的可显示模型档案（解析模型显示名；缺省或未命中显示 modelId）。 */
  models?: readonly { readonly modelId: string; readonly displayName: string }[] | undefined
}

/**
 * Render the generation stage for one in-flight submission.
 * @param props.t - the merged-dictionary translate helper.
 * @param props.info - the frozen submission info to display.
 * @param props.models - model options for display-name resolution.
 * @returns the generation stage region element.
 */
export function GenerationStage(props: GenerationStageProps): ReactNode {
  const { t, info, models } = props
  const modelLabel = models?.find(option => option.modelId === info.modelId)?.displayName ?? info.modelId
  const titleKey = info.phase === 'submitting'
    ? 'preview.submitting'
    : info.phase === 'generating' ? 'preview.generating' : 'preview.saving'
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
          <IconSparkleRegular size={28} />
        </span>
        <p className={css.stageTitle}>{t(titleKey)}</p>
        <p className={css.stageModel}>{modelLabel}</p>
      </div>
      <div className={css.stageDetails}>
        <div className={css.stageDetailRow}>
          <span className={css.stageDetailLabel}>{t('stage.promptLabel')}</span>
          <p className={css.stagePrompt} data-testid='generation-stage-prompt'>{info.prompt}</p>
        </div>
        <div className={css.stageDetailRow}>
          <span className={css.stageDetailLabel}>{t('stage.paramsLabel')}</span>
          <p className={css.stageParams} data-testid='generation-stage-params'>{params}</p>
        </div>
      </div>
    </div>
  )
}
