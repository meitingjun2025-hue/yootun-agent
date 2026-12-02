/**
 * 画像四维卡（账号总览下钻与作品详情弹层共用，1201 单 B 抽出；单 C3 按定稿
 * 图 2 排为 2×2）：性别环 + 年龄柱一行、兴趣标签 + 地域横条一行，图形统一走
 * share-charts（接口 value 即 0..100 百分点，图例 / 柱顶 / 条尾只显示百分比；
 * 兴趣只显示名称标签，占比进 aria）。整体缺失显示一条维度缺失文案；单维度
 * 缺失该卡显示卡内空态，地域（前 10）/ 兴趣（前 8）附 Top 截断说明。
 * @module
 */
import type { ReactNode } from 'react'
import { ShareBars, ShareColumns, ShareDonut, ShareTags, type ShareSlice } from './share-charts.tsx'
import type { Translate } from './format.ts'
import css from './workbench.module.css'

/** 画像四维（null = 本次未提供该维度）。 */
export interface PortraitDimensions {
  gender: ShareSlice[] | null
  age: ShareSlice[] | null
  city: ShareSlice[] | null
  interest: ShareSlice[] | null
}

/** 分布取前 N（按占比降序；长尾不渲染成无限列表）。 */
function topSlices(slices: ShareSlice[] | null, limit: number): ShareSlice[] {
  if (slices === null) return []
  return [...slices].sort((left, right) => right.share - left.share).slice(0, limit)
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
 * 性别环 / 年龄柱 / 兴趣标签 / 地域条两行排布，单维度缺失显示卡内空态。
 * @param props.t - 页面翻译函数。
 * @param props.profile - 画像四维投影。
 * @param props.genderDonutAdjacent - 性别环的图例与圆环紧邻靠左（详情弹层）；
 *   缺省图例撑满、圆环在卡内行尾（账号总览下钻）。
 * @returns 画像区内容。
 */
export function PortraitCards(props: {
  t: Translate
  profile: PortraitDimensions | null
  genderDonutAdjacent?: boolean
}): ReactNode {
  const t = props.t
  const profile = props.profile
  if (profile === null) return <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>
  const sliceAria = (name: string, share: string): string => t('portrait.sliceAria', { name, share })
  return (
    <>
      <div className={css.portraitGrid}>
        <PortraitCard title={t('portrait.gender')}>
          {profile.gender !== null
            ? <ShareDonut adjacent={props.genderDonutAdjacent === true} slices={profile.gender} title={t('portrait.gender')} aria={(title, share) => t('portrait.aria', { title, share })} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
        <PortraitCard title={t('portrait.age')}>
          {profile.age !== null
            ? <ShareColumns slices={profile.age} aria={sliceAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
      </div>
      <div className={css.portraitGrid}>
        <PortraitCard
          title={t('portrait.interest')}
          {...(profile.interest !== null ? { note: t('portrait.topNote', { top: Math.min(8, profile.interest.length), total: profile.interest.length }) } : {})}
        >
          {profile.interest !== null
            ? <ShareTags slices={topSlices(profile.interest, 8)} aria={sliceAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
        <PortraitCard
          title={t('portrait.city')}
          {...(profile.city !== null ? { note: t('portrait.topNote', { top: Math.min(10, profile.city.length), total: profile.city.length }) } : {})}
        >
          {profile.city !== null
            ? <ShareBars slices={topSlices(profile.city, 10)} aria={sliceAria} />
            : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
        </PortraitCard>
      </div>
    </>
  )
}
