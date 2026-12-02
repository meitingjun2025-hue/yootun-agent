/**
 * 画像四维卡（账号总览下钻与作品详情弹层共用，1201 单 B 抽出）：性别环形 +
 * 年龄柱状一行、城市横条 + 兴趣横条一行，图形统一走 kit DonutChart /
 * ColumnChart / RankBars。整体缺失显示一条维度缺失文案；单维度缺失该卡显示
 * 卡内空态，城市 / 兴趣附 Top 截断说明。
 * @module
 */
import type { ReactNode } from 'react'
import { ColumnChart, DonutChart, RankBars, type PortraitSlice } from '@yootun/dsh-client-ui-kit'
import type { Translate } from './format.ts'
import css from './workbench.module.css'

/** 画像四维（null = 本次未提供该维度）。 */
export interface PortraitDimensions {
  gender: PortraitSlice[] | null
  age: PortraitSlice[] | null
  city: PortraitSlice[] | null
  interest: PortraitSlice[] | null
}

/** 省市分布取 Top 5（按人数降序；长尾不渲染成无限列表）。 */
function topSlices(slices: PortraitSlice[] | null): PortraitSlice[] {
  if (slices === null) return []
  return [...slices].sort((left, right) => right.count - left.count).slice(0, 5)
}

/** 维度完整总数（占比分母：长尾截断后 share 仍按全量计算）。 */
function dimensionTotal(slices: PortraitSlice[]): number {
  return slices.reduce((sum, slice) => sum + slice.count, 0)
}

/** 单维画像卡：标题行（小标题 + 截断说明）+ 图形或维度缺失文案。 */
function PortraitCard(props: { title: string; note?: string; children: ReactNode }): ReactNode {
  return (
    <div className={css.portraitCard}>
      <span className={css.portraitCardTitleRow}>
        <span className={css.portraitCardTitle}>{props.title}</span>
        {props.note !== undefined && <span className={css.portraitCardNote}>{props.note}</span>}
      </span>
      {props.children}
    </div>
  )
}

/**
 * 画像四维卡：profile null（未提供任何维度）显示一条维度缺失文案；非 null 按
 * 性别环 / 年龄柱 / 城市条 / 兴趣条两行排布，单维度缺失显示卡内空态。
 * @param props.t - 页面翻译函数。
 * @param props.localeTag - 数值格式化 locale 标签。
 * @param props.profile - 画像四维投影。
 * @returns 画像区内容。
 */
export function PortraitCards(props: { t: Translate; localeTag: string; profile: PortraitDimensions | null }): ReactNode {
  const t = props.t
  const locale = props.localeTag
  const profile = props.profile
  if (profile === null) return <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>
  const portraitAria = (title: string, count: number): string => t('portrait.aria', { title, count })
  const barAria = (name: string, count: number, share: number): string => t('portrait.barAria', { name, count, share })
  const columnAria = (name: string, count: number, share: number): string => t('portrait.columnAria', { name, count, share })
  return (
    <>
      <div className={css.portraitGrid}>
        <PortraitCard title={t('portrait.gender')}>
          {profile.gender !== null
            ? <DonutChart slices={profile.gender} localeTag={locale} totalLabel={t('portrait.total')} title={t('portrait.gender')} aria={portraitAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
        <PortraitCard title={t('portrait.age')}>
          {profile.age !== null
            ? <ColumnChart slices={profile.age} localeTag={locale} aria={columnAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
      </div>
      <div className={css.portraitGrid}>
        <PortraitCard
          title={t('portrait.city')}
          {...(profile.city !== null ? { note: t('portrait.topNote', { top: Math.min(5, profile.city.length), total: profile.city.length }) } : {})}
        >
          {profile.city !== null
            ? <RankBars slices={topSlices(profile.city)} total={dimensionTotal(profile.city)} localeTag={locale} aria={barAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
        <PortraitCard
          title={t('portrait.interest')}
          {...(profile.interest !== null ? { note: t('portrait.topNote', { top: Math.min(5, profile.interest.length), total: profile.interest.length }) } : {})}
        >
          {profile.interest !== null
            ? <RankBars slices={topSlices(profile.interest)} total={dimensionTotal(profile.interest)} localeTag={locale} aria={barAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
      </div>
    </>
  )
}
