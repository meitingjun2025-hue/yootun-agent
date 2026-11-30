/**
 * 作品封面（对照视频号同名组件）：img 铺满 + 懒加载；加载失败 / 缺失 / 非
 * http(s) 源 → 占位块（居中「封面」小字），不隐藏所在行。表格缩略与详情大图
 * 复用同一结构（小红书作品无时长角标字段）。类型徽标（图文 / 视频）同为表格
 * 行与详情弹层共用的展示件。
 * @module
 */
import { useState, type ReactNode } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { EMPTY, safeHttpUrl, type Translate } from './format.ts'
import css from './workbench.module.css'

export interface WorkCoverProps {
  t: Translate
  coverUrl: string | null
  size?: 'small' | 'large'
}

/** 作品封面组件（key 绑定 URL 由调用方保证：URL 变化时强制重挂载重试）。 */
export function WorkCover(props: WorkCoverProps): ReactNode {
  const t = props.t
  const [failed, setFailed] = useState(false)
  const safeSrc = safeHttpUrl(props.coverUrl)
  const showImg = safeSrc !== null && !failed
  return (
    <span className={props.size === 'large' ? `${css.cover} ${css.coverLarge}` : css.cover}>
      {showImg
        ? (
            <img
              className={css.coverImg}
              src={safeSrc}
              alt=''
              loading='lazy'
              referrerPolicy='no-referrer'
              onError={() => { setFailed(true) }}
            />
          )
        : <span aria-hidden='true'>{t('cover.fallback')}</span>}
    </span>
  )
}

/** 类型徽标（图文 / 视频；缺失恒「—」，未知类型不猜语义、直出服务端原文）。 */
export function NoteTypeBadge(props: { noteType: string | null; t: Translate }): ReactNode {
  const value = props.noteType
  if (value === null) return <span>{EMPTY}</span>
  if (value === 'image' || value === 'image_text' || value === '图文') return <Tag>{props.t('col.type.image')}</Tag>
  if (value === 'video' || value === '视频') return <Tag>{props.t('col.type.video')}</Tag>
  return <Tag>{value}</Tag>
}
