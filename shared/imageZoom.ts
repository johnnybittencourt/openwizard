export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 8
export type ZoomView = { s: number; x: number; y: number }

export function zoomAt(v: ZoomView, factor: number, cx: number, cy: number): ZoomView {
  const s = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v.s * factor))
  const r = s / v.s
  return { s, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r }
}
