import type { JSX } from 'react'
import type Konva from 'konva'
import type { KonvaEventObject } from 'konva/lib/Node'
import { Arrow, Ellipse, Group, Image as KImage, Line, Rect, Text } from 'react-konva'
import { getStroke } from 'perfect-freehand'
import { dashArray, type DrawShape, type EllipseShape, type FrameShape, type ImageShape, type InspectionLineShape, type InspectionSlipShape, type NoteShape, type RectShape, type RequestCardShape, type Shape, type TableShape, type TextShape } from '@shared/shapes'
import { defectCount, defectScore, FORM_LABELS } from '@shared/inspection'
import { useImage } from '../useImage'

export interface ShapeHandlers {
  onPointerDown(shape: Shape, e: KonvaEventObject<PointerEvent>): void
  onDblClick(shape: Shape, e: KonvaEventObject<MouseEvent | TouchEvent>): void
  onDragStart(shape: Shape, e: KonvaEventObject<DragEvent>): void
  onDragMove(shape: Shape, e: KonvaEventObject<DragEvent>): void
  onDragEnd(shape: Shape, e: KonvaEventObject<DragEvent>): void
  onTransformEnd(shape: Shape, e: KonvaEventObject<Event>): void
}

export interface ShapeViewProps {
  shape: Shape
  /** ドラフト(作成中プレビュー)は操作不可 */
  draft?: boolean
  draggable: boolean
  handlers?: ShapeHandlers
  /**
   * A モード(帳票)で連絡票の中に描く明細行(order 昇順)。
   * ShapeView は 1 図形しか受け取らないので、「子を集めて中に描く」のはここでしか成立しない。
   * B モードでは渡さない(明細は単独のカードとして別に描かれる)。
   */
  lines?: InspectionLineShape[]
}

const FONT = "'Yu Gothic UI', 'Hiragino Sans', 'Noto Sans JP', 'Segoe UI', system-ui, sans-serif"
const DISPLAY = "'Lora', 'Yu Mincho', 'Hiragino Mincho ProN', 'Noto Serif JP', Georgia, serif"
const STATUS_BG: Record<string, string> = { 未受付: '#e8e6dc', 受付: '#dfe9f2', 検査中: '#f6e4da', 保留: '#ebe4f0', 差戻し: '#f3dcd4', 完了: '#e4e9d9', 取消: '#e8e6dc' }

/** 1 図形 = 1 Group。Group に shapeId 属性を付け、当たり判定から図形を逆引きする */
export function ShapeView({ shape, draft, draggable, handlers, lines }: ShapeViewProps): JSX.Element {
  const common = {
    id: shape.id,
    shapeId: shape.id,
    x: shape.x,
    y: shape.y,
    rotation: shape.rotation,
    draggable: draggable && !draft,
    opacity: draft ? 0.7 : 1,
    listening: !draft,
    onPointerDown: handlers ? (e: KonvaEventObject<PointerEvent>) => handlers.onPointerDown(shape, e) : undefined,
    onDblClick: handlers ? (e: KonvaEventObject<MouseEvent>) => handlers.onDblClick(shape, e) : undefined,
    onDblTap: handlers ? (e: KonvaEventObject<TouchEvent>) => handlers.onDblClick(shape, e) : undefined,
    onDragStart: handlers ? (e: KonvaEventObject<DragEvent>) => handlers.onDragStart(shape, e) : undefined,
    onDragMove: handlers ? (e: KonvaEventObject<DragEvent>) => handlers.onDragMove(shape, e) : undefined,
    onDragEnd: handlers ? (e: KonvaEventObject<DragEvent>) => handlers.onDragEnd(shape, e) : undefined,
    onTransformEnd: handlers ? (e: KonvaEventObject<Event>) => handlers.onTransformEnd(shape, e) : undefined
  }

  switch (shape.type) {
    case 'draw':
      return (
        <Group {...common}>
          <DrawView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'text':
      return (
        <Group {...common}>
          <TextView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'note':
      return (
        <Group {...common}>
          <NoteView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'arrow':
      return (
        <Group {...common}>
          {shape.headStart || shape.headEnd ? (
            <Arrow
              points={[0, 0, shape.dx, shape.dy]}
              stroke={shape.color}
              fill={shape.color}
              strokeWidth={shape.size}
              dash={dashArray(shape.dash, shape.size)}
              pointerLength={10 + shape.size}
              pointerWidth={10 + shape.size}
              pointerAtBeginning={shape.headStart}
              pointerAtEnding={shape.headEnd}
              hitStrokeWidth={16}
              lineCap="round"
            />
          ) : (
            <Line points={[0, 0, shape.dx, shape.dy]} stroke={shape.color} strokeWidth={shape.size} dash={dashArray(shape.dash, shape.size)} hitStrokeWidth={16} lineCap="round" />
          )}
          <LockBadge shape={shape} />
        </Group>
      )
    case 'rect':
      return (
        <Group {...common}>
          <GeoView shape={shape} />
          <LabelView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'ellipse':
      return (
        <Group {...common}>
          <Ellipse
            x={shape.w / 2}
            y={shape.h / 2}
            radiusX={Math.max(1, shape.w / 2)}
            radiusY={Math.max(1, shape.h / 2)}
            stroke={shape.color}
            strokeWidth={shape.size}
            dash={dashArray(shape.dash, shape.size)}
            fill={shape.fill === 'transparent' ? 'rgba(0,0,0,0.001)' : shape.fill}
            hitStrokeWidth={12}
          />
          <LabelView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'image':
      return (
        <Group {...common}>
          <ImageView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'frame':
      return (
        <Group {...common}>
          <FrameView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'table':
      return (
        <Group {...common}>
          <TableView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'request-card':
      return (
        <Group {...common}>
          <CardView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'inspection-slip':
      return (
        <Group {...common}>
          <SlipView shape={shape} lines={lines} />
          <LockBadge shape={shape} />
        </Group>
      )
    case 'inspection-line':
      return (
        <Group {...common}>
          <LineView shape={shape} />
          <LockBadge shape={shape} />
        </Group>
      )
  }
}

/** 区画: 中身の操作を邪魔しないよう、当たり判定は見出し帯と枠線だけ */
function FrameView({ shape }: { shape: FrameShape }): JSX.Element {
  const { w, h } = shape
  return (
    <>
      <Rect width={w} height={h} fill={`${shape.color}12`} stroke={shape.color} strokeWidth={1.5} dash={[8, 6]} cornerRadius={10} listening={false} />
      <Rect width={w} height={h} stroke="rgba(0,0,0,0.001)" strokeWidth={1} hitStrokeWidth={14} cornerRadius={10} />
      <Rect x={0} y={-30} width={Math.min(w, Math.max(80, shape.title.length * 14 + 24))} height={28} fill={shape.color} cornerRadius={[8, 8, 0, 0]} />
      <Text text={shape.title || '区画'} x={10} y={-30} height={28} verticalAlign="middle" fontSize={13} fontStyle="bold" fontFamily={FONT} fill="#fff" listening={false} />
    </>
  )
}

/** 四角系の図形(四角・角丸・三角・ひし形・六角) */
function GeoView({ shape }: { shape: RectShape }): JSX.Element {
  const { w, h } = shape
  const stroke = { stroke: shape.color, strokeWidth: shape.size, dash: dashArray(shape.dash, shape.size), hitStrokeWidth: 12, lineJoin: 'round' as const }
  const fill = shape.fill === 'transparent' ? 'rgba(0,0,0,0.001)' : shape.fill
  if (shape.kind === 'rect' || shape.kind === 'rounded') {
    return <Rect width={w} height={h} cornerRadius={shape.kind === 'rounded' ? Math.min(w, h) * 0.2 : 4} fill={fill} {...stroke} />
  }
  const pts =
    shape.kind === 'triangle'
      ? [w / 2, 0, w, h, 0, h]
      : shape.kind === 'diamond'
        ? [w / 2, 0, w, h / 2, w / 2, h, 0, h / 2]
        : [w * 0.25, 0, w * 0.75, 0, w, h / 2, w * 0.75, h, w * 0.25, h, 0, h / 2]
  return <Line points={pts} closed fill={fill} {...stroke} />
}

/** 図形の中のラベル */
function LabelView({ shape }: { shape: RectShape | EllipseShape }): JSX.Element | null {
  if (!shape.label) return null
  return (
    <Text
      text={shape.label}
      x={8}
      y={8}
      width={Math.max(1, shape.w - 16)}
      height={Math.max(1, shape.h - 16)}
      align="center"
      verticalAlign="middle"
      fontSize={shape.fontSize}
      fontFamily={FONT}
      fill={shape.color}
      wrap="word"
      ellipsis
      listening={false}
    />
  )
}

function DrawView({ shape }: { shape: DrawShape }): JSX.Element {
  if (shape.opacity < 1) {
    // 蛍光ペン: 太い半透明の線
    return (
      <Line
        points={shape.points}
        stroke={shape.color}
        strokeWidth={shape.size * 4}
        opacity={shape.opacity}
        lineCap="round"
        lineJoin="round"
        tension={0.3}
        hitStrokeWidth={Math.max(shape.size * 4, 14)}
        globalCompositeOperation="multiply"
      />
    )
  }
  const pts: number[][] = []
  for (let i = 0; i < shape.points.length; i += 2) pts.push([shape.points[i]!, shape.points[i + 1]!])
  const outline = getStroke(pts, { size: shape.size * 2, thinning: 0.5, smoothing: 0.5, streamline: 0.5 })
  return (
    <>
      <Line points={outline.flat()} closed fill={shape.color} />
      <Line points={shape.points} stroke="rgba(0,0,0,0.001)" strokeWidth={1} hitStrokeWidth={14} />
    </>
  )
}

function fontStyleOf(s: { bold: boolean; italic: boolean }): string {
  return [s.bold ? 'bold' : '', s.italic ? 'italic' : ''].filter(Boolean).join(' ') || 'normal'
}

function TextView({ shape }: { shape: TextShape }): JSX.Element {
  return (
    <Text
      text={shape.text || ' '}
      width={shape.w}
      fontSize={shape.fontSize}
      fontFamily={FONT}
      fontStyle={fontStyleOf(shape)}
      textDecoration={shape.underline ? 'underline' : ''}
      align={shape.align}
      fill={shape.color}
      lineHeight={1.3}
      wrap="word"
    />
  )
}

function NoteView({ shape }: { shape: NoteShape }): JSX.Element {
  return (
    <>
      <Rect width={shape.w} height={shape.h} fill={shape.color} shadowColor="rgba(20,20,19,.16)" shadowBlur={10} shadowOffsetY={3} cornerRadius={4} />
      <Text
        text={shape.text}
        x={12}
        y={12}
        width={shape.w - 24}
        height={shape.h - 24}
        fontSize={shape.fontSize}
        fontFamily={FONT}
        fontStyle={fontStyleOf(shape)}
        textDecoration={shape.underline ? 'underline' : ''}
        align={shape.align}
        fill="#141413"
        lineHeight={1.35}
        wrap="word"
        ellipsis
      />
    </>
  )
}

/** ロック中の印(右上の小さな鍵) */
function LockBadge({ shape }: { shape: Shape }): JSX.Element | null {
  if (!shape.locked) return null
  const w = shape.type === 'arrow' ? Math.max(shape.dx, 0) : shape.w
  return <Text text="🔒" x={w - 18} y={-20} fontSize={14} listening={false} />
}

function ImageView({ shape }: { shape: ImageShape }): JSX.Element {
  const img = useImage(shape.src)
  if (!img) {
    return (
      <>
        <Rect width={shape.w} height={shape.h} fill="#f3f4f6" stroke="#d9dde3" dash={[6, 4]} />
        <Text text={shape.name || '画像'} width={shape.w} height={shape.h} align="center" verticalAlign="middle" fontFamily={FONT} fontSize={12} fill="#6f6d64" />
      </>
    )
  }
  return <KImage image={img} width={shape.w} height={shape.h} crop={shape.crop ? { x: shape.crop.x, y: shape.crop.y, width: shape.crop.w, height: shape.crop.h } : undefined} />
}

/** 表: 罫線とセル文字。セルには cellId 属性を付けてダブルクリックで編集できるようにする */
function TableView({ shape }: { shape: TableShape }): JSX.Element {
  const xs = [0]
  for (const w of shape.colWidths) xs.push(xs[xs.length - 1]! + w)
  const ys = [0]
  for (const h of shape.rowHeights) ys.push(ys[ys.length - 1]! + h)
  const W = xs[xs.length - 1]!
  const H = ys[ys.length - 1]!
  return (
    <>
      <Rect width={W} height={H} fill="#fffefb" stroke={shape.color} strokeWidth={1.2} />
      {shape.headerRow && shape.rowHeights[0] !== undefined && <Rect width={W} height={shape.rowHeights[0]} fill="#f3f1ea" listening={false} />}
      {xs.slice(1, -1).map((x, i) => (
        <Line key={`v${i}`} points={[x, 0, x, H]} stroke={shape.color} strokeWidth={0.8} listening={false} />
      ))}
      {ys.slice(1, -1).map((y, i) => (
        <Line key={`h${i}`} points={[0, y, W, y]} stroke={shape.color} strokeWidth={0.8} listening={false} />
      ))}
      {shape.cells.map((row, r) =>
        row.map((text, c) => (
          <Text
            key={`${r}-${c}`}
            x={xs[c]! + 6}
            y={ys[r]! + 4}
            width={Math.max(1, (shape.colWidths[c] ?? 0) - 12)}
            height={Math.max(1, (shape.rowHeights[r] ?? 0) - 8)}
            text={text}
            fontSize={shape.fontSize}
            fontFamily={FONT}
            fontStyle={shape.headerRow && r === 0 ? 'bold' : 'normal'}
            fill="#141413"
            verticalAlign="middle"
            wrap="word"
            ellipsis
            cellR={r}
            cellC={c}
          />
        ))
      )}
    </>
  )
}

function CardView({ shape: s }: { shape: RequestCardShape }): JSX.Element {
  const w = s.w
  const h = s.h
  const rowY = [40, 62, 84]
  const status = s.status
  const badge = STATUS_BG[status] ?? '#e5e7eb'
  const badges = [
    s.linkedShapeIds.length ? `📎 図面 ${s.linkedShapeIds.length}` : '',
    s.kintoneRecordId ? `kintone #${s.kintoneRecordId}` : ''
  ]
    .filter(Boolean)
    .join('   ')
  const urgent = s.priority === '至急'
  const cancelled = s.status === '取消'
  const head = s.no ? `${s.no}` : s.title
  return (
    <>
      <Rect
        width={w}
        height={h}
        fill={cancelled ? '#f3f1ea' : '#fdf8ee'}
        stroke={urgent ? '#b5462b' : cancelled ? '#d6d3c6' : '#dfcaa4'}
        strokeWidth={urgent ? 2 : 1}
        cornerRadius={6}
        shadowColor="rgba(20,20,19,.10)"
        shadowBlur={8}
        shadowOffsetY={2}
        opacity={cancelled ? 0.7 : 1}
      />
      {urgent && <Rect x={0} y={0} width={6} height={h} fill="#b5462b" cornerRadius={[6, 0, 0, 6]} />}
      <Text text={head} x={12} y={10} width={w - 80} fontSize={14} fontStyle="bold" fontFamily={DISPLAY} fill="#141413" ellipsis wrap="none" />
      {s.no && s.title && s.title !== '検査依頼' && (
        <Text text={s.title} x={12} y={27} width={w - 80} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      )}
      {badges && <Text text={badges} x={10} y={h - 38} width={w - 20} fontSize={10} fontFamily={FONT} fill="#5f7a45" ellipsis wrap="none" />}
      <Rect x={w - 66} y={9} width={56} height={20} fill={badge} cornerRadius={10} />
      <Text text={status} x={w - 66} y={9} width={56} height={20} align="center" verticalAlign="middle" fontSize={11} fontFamily={FONT} fill="#141413" />
      <Text text="部門" x={10} y={rowY[0]} fontSize={12} fontStyle="bold" fontFamily={FONT} fill="#141413" />
      <Text text={s.dept || '-'} x={50} y={rowY[0]} width={w - 60} fontSize={12} fontFamily={FONT} fill="#514f47" ellipsis wrap="none" />
      <Text text="品番" x={10} y={rowY[1]} fontSize={12} fontStyle="bold" fontFamily={FONT} fill="#141413" />
      <Text text={s.partNo || '-'} x={50} y={rowY[1]} width={w - 60} fontSize={12} fontFamily={FONT} fill="#514f47" ellipsis wrap="none" />
      <Text text="ロット" x={10} y={rowY[2]} fontSize={12} fontStyle="bold" fontFamily={FONT} fill="#141413" />
      <Text text={s.lot || '-'} x={50} y={rowY[2]} width={70} fontSize={12} fontFamily={FONT} fill="#514f47" ellipsis wrap="none" />
      <Text text="数量" x={126} y={rowY[2]} fontSize={12} fontStyle="bold" fontFamily={FONT} fill="#141413" />
      <Text text={s.qty || '-'} x={160} y={rowY[2]} width={w - 170} fontSize={12} fontFamily={FONT} fill="#514f47" ellipsis wrap="none" />
      <Text text={s.requester || '(依頼者未設定)'} x={10} y={h - 20} width={w / 2} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      <Text text={s.requestedAt} x={w / 2} y={h - 20} width={w / 2 - 10} align="right" fontSize={10} fontFamily={FONT} fill="#6f6d64" />
    </>
  )
}

/**
 * 検査連絡票のヘッダ。CardView と同じ絶対座標直書きの流儀に揃えている
 * (レイアウトエンジンが無いので、LockBadge の右上基準や当たり判定と噛み合わせるため)。
 * 明細表の描画はステップ 8 で足す。
 */
function SlipView({ shape: s, lines }: { shape: InspectionSlipShape; lines?: InspectionLineShape[] }): JSX.Element {
  const w = s.w
  const rows = lines ?? []
  // 図形の高さは必ず s.h のまま。描画だけ広げると、外接矩形(shapeBounds)が実際より小さくなり
  // PNG 書き出し・全体表示・ミニマップから下がはみ出て切れる。
  // 収まらない行は「+N 行」と示し、連絡票を縦に広げれば見えるようにする
  const h = s.h
  const badge = STATUS_BG[s.status] ?? '#e5e7eb'
  const cancelled = s.status === '取消'
  const head = s.no || '(受付番号 未採番)'
  const when = [s.desiredDate, s.desiredTime].filter(Boolean).join(' ')
  return (
    <>
      <Rect
        width={w}
        height={h}
        fill={cancelled ? '#f3f1ea' : '#fbfaf6'}
        stroke={cancelled ? '#d6d3c6' : '#b9b5a6'}
        strokeWidth={1}
        cornerRadius={4}
        shadowColor="rgba(20,20,19,.10)"
        shadowBlur={8}
        shadowOffsetY={2}
        opacity={cancelled ? 0.7 : 1}
      />
      {/* 帳票らしく見出し帯を敷く */}
      <Rect x={0} y={0} width={w} height={30} fill="#efece2" cornerRadius={[4, 4, 0, 0]} />
      <Line points={[0, 30, w, 30]} stroke="#b9b5a6" strokeWidth={1} />
      <Text text={`様式-${s.formType}　${FORM_LABELS[s.formType]}`} x={10} y={9} width={w - 96} fontSize={12} fontStyle="bold" fontFamily={DISPLAY} fill="#141413" ellipsis wrap="none" />
      <Rect x={w - 84} y={7} width={74} height={16} fill={badge} cornerRadius={8} />
      <Text text={s.status} x={w - 84} y={10} width={74} align="center" fontSize={10} fontFamily={FONT} fill="#3f3d37" />
      <Text text={head} x={10} y={38} width={w - 20} fontSize={13} fontStyle="bold" fontFamily={DISPLAY} fill="#141413" ellipsis wrap="none" />
      <Text text={s.projectName || '(工事名 未入力)'} x={10} y={58} width={w - 20} fontSize={11} fontFamily={FONT} fill="#3f3d37" ellipsis wrap="none" />
      <Text text={[s.structure, s.block].filter(Boolean).join(' / ')} x={10} y={76} width={w - 20} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      <Text text={when ? `希望 ${when}` : ''} x={10} y={94} width={w - 20} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      <Text text={s.place} x={10} y={112} width={w - 20} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      {rows.length === 0 && (
        <Text text={s.reqTeam || s.reqBy ? `依頼元 ${[s.reqTeam, s.reqBy].filter(Boolean).join(' ')}` : ''} x={10} y={h - 20} width={w - 20} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      )}
      {rows.length > 0 && <SlipLines rows={rows} w={w} h={h} />}
    </>
  )
}

// A モード(帳票)の明細表の寸法
const SLIP_HEAD_H = 134
const TABLE_HEAD_H = 20
const ROW_H = 22
const FOOT_H = 16
/** 列: 区分 / 部材番号 / 検査長 / 欠陥 / 合計 / 判定 */
const COLS: Array<{ label: string; w: number; align?: 'right' | 'center' }> = [
  { label: '区分', w: 40, align: 'center' },
  { label: '部材番号', w: 110 },
  { label: '検査長', w: 52, align: 'right' },
  { label: '欠陥', w: 44, align: 'right' },
  { label: '合計', w: 44, align: 'right' },
  { label: '判定', w: 60, align: 'center' }
]

/**
 * 連絡票の中の明細表(A モード)。
 *
 * 必ず ShapeView が返す Group の中に描くこと。Layer の外に別コンポーネントで描くと
 * exportPng の layer.toDataURL に含まれず、PNG 書き出しから静かに消える。
 *
 * 各行の Group には shapeId を付ける。shapeIdOf は親を遡って最初の shapeId を返すので、
 * 付けないと行のクリックが全部 連絡票に吸われて明細を選べなくなる。
 */
function SlipLines({ rows, w, h }: { rows: InspectionLineShape[]; w: number; h: number }): JSX.Element {
  const xs = [0]
  for (const c of COLS) xs.push(xs[xs.length - 1]! + c.w)
  const tableW = Math.min(w - 16, xs[xs.length - 1]!)
  const y0 = SLIP_HEAD_H
  // 連絡票の枠に収まる行数だけ描く
  const capacity = Math.max(0, Math.floor((h - y0 - FOOT_H - TABLE_HEAD_H) / ROW_H))
  const shown = rows.slice(0, capacity)
  const hidden = rows.length - shown.length
  const tableH = TABLE_HEAD_H + shown.length * ROW_H
  const line = '#c5c1b2'
  return (
    <>
      <Rect x={8} y={y0} width={tableW} height={tableH} fill="#ffffff" stroke={line} strokeWidth={1} listening={false} />
      <Rect x={8} y={y0} width={tableW} height={TABLE_HEAD_H} fill="#f3f1ea" listening={false} />
      {COLS.map((c, i) => (
        <Text
          key={`th${i}`}
          x={8 + xs[i]! + 4}
          y={y0 + 5}
          width={c.w - 8}
          align={c.align ?? 'left'}
          text={c.label}
          fontSize={9}
          fontFamily={FONT}
          fill="#6f6d64"
          listening={false}
        />
      ))}
      {xs.slice(1, -1).map((x, i) => (
        <Line key={`v${i}`} points={[8 + x, y0, 8 + x, y0 + tableH]} stroke={line} strokeWidth={0.6} listening={false} />
      ))}
      {shown.map((_r, i) => (
        <Line key={`h${i}`} points={[8, y0 + TABLE_HEAD_H + i * ROW_H, 8 + tableW, y0 + TABLE_HEAD_H + i * ROW_H]} stroke={line} strokeWidth={0.6} listening={false} />
      ))}
      {shown.map((r, i) => {
        const ry = y0 + TABLE_HEAD_H + i * ROW_H
        const n = defectCount(r)
        const score = defectScore(r)
        const ng = r.judgment === '不適合'
        const cell = (idx: number, text: string, fill = '#141413') => (
          <Text
            key={`c${idx}`}
            x={8 + xs[idx]! + 4}
            y={ry + 5}
            width={COLS[idx]!.w - 8}
            align={COLS[idx]!.align ?? 'left'}
            text={text}
            fontSize={10}
            fontFamily={FONT}
            fill={fill}
            ellipsis
            wrap="none"
            listening={false}
          />
        )
        return (
          // shapeId を付けて、この行だけを選べるようにする
          <Group key={r.id} shapeId={r.id} opacity={r.voided ? 0.45 : 1}>
            <Rect x={8} y={ry} width={tableW} height={ROW_H} fill={ng ? '#f9ecea' : 'rgba(0,0,0,0.001)'} />
            {cell(0, r.kind, '#6f6d64')}
            {cell(1, r.memberNo || '(未入力)', r.memberNo ? '#141413' : '#a8a496')}
            {cell(2, r.inspectedLength)}
            {cell(3, n ? String(n) : '', n ? '#b5462b' : '#6f6d64')}
            {cell(4, n ? String(score) : '', n ? '#b5462b' : '#6f6d64')}
            {cell(5, r.judgment === '未判定' ? '' : r.judgment, ng ? '#b5462b' : '#5f7a45')}
            {r.voided && <Line points={[8, ry + ROW_H / 2, 8 + tableW, ry + ROW_H / 2]} stroke="#8a8578" strokeWidth={1} listening={false} />}
          </Group>
        )
      })}
      <Text
        text={`${hidden ? `+${hidden} 行　` : ''}${rows.filter((r) => !r.voided).length} 行　合計 ${rows.filter((r) => !r.voided).reduce((n, r) => n + defectScore(r), 0).toFixed(1)}`}
        x={8}
        y={y0 + tableH + 4}
        width={tableW}
        align="right"
        fontSize={9}
        fontFamily={FONT}
        fill="#6f6d64"
        listening={false}
      />
    </>
  )
}

/** 明細行(B モードで単独カードとして描くときの見た目) */
function LineView({ shape: s }: { shape: InspectionLineShape }): JSX.Element {
  const w = s.w
  const h = s.h
  const score = defectScore(s)
  const n = defectCount(s)
  const ng = s.judgment === '不適合'
  return (
    <>
      <Rect
        width={w}
        height={h}
        fill={s.voided ? '#f3f1ea' : '#ffffff'}
        stroke={ng ? '#b5462b' : s.voided ? '#d6d3c6' : '#cdc9ba'}
        strokeWidth={ng ? 2 : 1}
        cornerRadius={4}
        opacity={s.voided ? 0.7 : 1}
      />
      <Text text={s.kind} x={10} y={9} width={40} fontSize={10} fontFamily={FONT} fill="#6f6d64" />
      <Text text={s.memberNo || '(部材番号 未入力)'} x={52} y={7} width={w - 120} fontSize={12} fontStyle="bold" fontFamily={DISPLAY} fill="#141413" ellipsis wrap="none" />
      <Text text={s.judgment} x={w - 66} y={8} width={56} align="right" fontSize={11} fontFamily={FONT} fill={ng ? '#b5462b' : '#6f6d64'} />
      <Text text={s.inspectedLength ? `検査長 ${s.inspectedLength} m` : ''} x={10} y={30} width={w - 20} fontSize={10} fontFamily={FONT} fill="#6f6d64" ellipsis wrap="none" />
      <Text text={n ? `欠陥 ${n} 件　合計 ${score}` : '欠陥なし'} x={10} y={48} width={w - 20} fontSize={10} fontFamily={FONT} fill={n ? '#b5462b' : '#6f6d64'} ellipsis wrap="none" />
      <Text text={s.corrected ? `是正済 ${s.correctedAt}` : ''} x={10} y={h - 20} width={w - 20} fontSize={10} fontFamily={FONT} fill="#5f7a45" ellipsis wrap="none" />
    </>
  )
}

/** 当たり判定で得たノードから図形 id を逆引き */
export function shapeIdOf(node: Konva.Node | null): string | null {
  let n: Konva.Node | null = node
  while (n) {
    const id = n.getAttr('shapeId') as string | undefined
    if (id) return id
    n = n.getParent()
  }
  return null
}
