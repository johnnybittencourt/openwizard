// Living ("Vivo") graph style: resting-position springs, gentle on-demand drift, bloom for new/changed notes,
// pre-rendered glow sprites, dot-grid pattern, keyboard ordering and note excerpt extraction.
import type { ForceSimulation } from '../../../shared/graph/simulation.js'
import type { GraphNode } from '../../../shared/graph/types.js'

export const SETTLE_DRIFT_MS = 2000
export const BLOOM_DURATION_MS = 1500
export const A11Y_NODE_CAP = 200
export const DOT_GRID_STEP = 24

const DRIFT_AMP = 2.4
const SPRING_K = 140
const SPRING_DAMP = 12
const SETTLE_EPS = 0.05
const BLOOM_MOVE_MS = 600
const SPRITE_SIZE = 64

export interface LivingState {
  n: number
  homeX: Float64Array
  homeY: Float64Array
  posX: Float64Array
  posY: Float64Array
  velX: Float64Array
  velY: Float64Array
  phase: Float64Array
  bloomStart: Float64Array
  bloomUntil: Float64Array
  bloomFromX: Float64Array
  bloomFromY: Float64Array
  frozen: boolean
  settleDriftUntil: number
  maxBloomUntil: number
  dragNode: number
  dragX: number
  dragY: number
  lastTime: number
}

export function createLivingState(): LivingState {
  return {
    n: 0,
    homeX: new Float64Array(0),
    homeY: new Float64Array(0),
    posX: new Float64Array(0),
    posY: new Float64Array(0),
    velX: new Float64Array(0),
    velY: new Float64Array(0),
    phase: new Float64Array(0),
    bloomStart: new Float64Array(0),
    bloomUntil: new Float64Array(0),
    bloomFromX: new Float64Array(0),
    bloomFromY: new Float64Array(0),
    frozen: false,
    settleDriftUntil: 0,
    maxBloomUntil: 0,
    dragNode: -1,
    dragX: 0,
    dragY: 0,
    lastTime: 0,
  }
}

function nodeChanged(prev: GraphNode, next: GraphNode): boolean {
  if (prev.label !== next.label || prev.kind !== next.kind || prev.path !== next.path) return true
  const pt = prev.tags
  const nt = next.tags
  if ((pt?.length ?? 0) !== (nt?.length ?? 0)) return true
  if (pt && nt) {
    for (let i = 0; i < pt.length; i++) if (pt[i] !== nt[i]) return true
  }
  return false
}

function closestExistingNeighbour(
  i: number,
  homeX: Float64Array,
  homeY: Float64Array,
  adj: readonly (readonly number[])[],
  existing: Uint8Array,
): [number, number] {
  const hx = homeX[i]!
  const hy = homeY[i]!
  let best = -1
  let bestD2 = Infinity
  const neighbours = adj[i]
  if (neighbours) {
    for (let k = 0; k < neighbours.length; k++) {
      const j = neighbours[k]!
      if (existing[j] !== 1) continue
      const dx = homeX[j]! - hx
      const dy = homeY[j]! - hy
      const d2 = dx * dx + dy * dy
      if (d2 < bestD2) {
        bestD2 = d2
        best = j
      }
    }
  }
  if (best < 0) {
    for (let j = 0; j < homeX.length; j++) {
      if (j === i || existing[j] !== 1) continue
      const dx = homeX[j]! - hx
      const dy = homeY[j]! - hy
      const d2 = dx * dx + dy * dy
      if (d2 < bestD2) {
        bestD2 = d2
        best = j
      }
    }
  }
  return best >= 0 ? [homeX[best]!, homeY[best]!] : [hx, hy]
}

/** Rebuilds typed arrays for the current graph and sets up bloom animations for added/changed notes. */
export function syncLivingNodes(
  state: LivingState,
  sim: ForceSimulation,
  nodes: readonly GraphNode[],
  prevNodes: readonly GraphNode[],
  prevIndex: ReadonlyMap<string, number>,
  adj: readonly (readonly number[])[],
  now: number,
  reducedMotion: boolean,
): void {
  const n = sim.n
  if (state.n !== n) {
    state.n = n
    state.homeX = new Float64Array(n)
    state.homeY = new Float64Array(n)
    state.posX = new Float64Array(n)
    state.posY = new Float64Array(n)
    state.velX = new Float64Array(n)
    state.velY = new Float64Array(n)
    state.phase = new Float64Array(n)
    state.bloomStart = new Float64Array(n)
    state.bloomUntil = new Float64Array(n)
    state.bloomFromX = new Float64Array(n)
    state.bloomFromY = new Float64Array(n)
  } else {
    state.velX.fill(0)
    state.velY.fill(0)
    state.bloomStart.fill(0)
    state.bloomUntil.fill(0)
  }

  const hasPrev = prevNodes.length > 0
  const existing = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    state.homeX[i] = sim.x[i]!
    state.homeY[i] = sim.y[i]!
    state.phase[i] = i * 2.399963229728653
    if (hasPrev && prevIndex.has(nodes[i]!.id)) existing[i] = 1
  }

  let maxBloom = 0
  for (let i = 0; i < n; i++) {
    const prevI = hasPrev ? prevIndex.get(nodes[i]!.id) : undefined
    const added = hasPrev && prevI === undefined
    const changed = prevI !== undefined && nodeChanged(prevNodes[prevI]!, nodes[i]!)
    if ((added || changed) && !reducedMotion) {
      const [fx, fy] = closestExistingNeighbour(i, state.homeX, state.homeY, adj, existing)
      state.bloomStart[i] = now
      state.bloomUntil[i] = now + BLOOM_DURATION_MS
      state.bloomFromX[i] = fx
      state.bloomFromY[i] = fy
      state.posX[i] = fx
      state.posY[i] = fy
      maxBloom = now + BLOOM_DURATION_MS
    } else {
      state.posX[i] = state.homeX[i]!
      state.posY[i] = state.homeY[i]!
    }
  }

  state.frozen = sim.settled
  state.settleDriftUntil = sim.settled && !reducedMotion ? now + SETTLE_DRIFT_MS : 0
  state.maxBloomUntil = maxBloom
  state.dragNode = -1
  state.lastTime = 0
}

/** Copies force layout positions into resting homes while the layout runs, then freezes and starts the 2 s settle drift. */
export function syncLivingHomes(state: LivingState, sim: ForceSimulation, now: number, reducedMotion: boolean): void {
  const n = Math.min(state.n, sim.n)
  for (let i = 0; i < n; i++) {
    state.homeX[i] = sim.x[i]!
    state.homeY[i] = sim.y[i]!
    if (i !== state.dragNode && state.bloomUntil[i]! <= now) {
      state.posX[i] = sim.x[i]!
      state.posY[i] = sim.y[i]!
      state.velX[i] = 0
      state.velY[i] = 0
    }
  }
  if (sim.settled && !state.frozen) {
    state.frozen = true
    state.settleDriftUntil = reducedMotion ? 0 : now + SETTLE_DRIFT_MS
  }
}

/**
 * Advances living-mode springs, gentle drift and bloom animations.
 * Allocation-free hot loop; returns true only while another animation frame is required.
 */
export function stepLiving(state: LivingState, now: number, pointerInside: boolean, reducedMotion: boolean): boolean {
  const n = state.n
  if (reducedMotion) {
    for (let i = 0; i < n; i++) {
      state.posX[i] = state.homeX[i]!
      state.posY[i] = state.homeY[i]!
      state.velX[i] = 0
      state.velY[i] = 0
      state.bloomUntil[i] = 0
    }
    state.settleDriftUntil = 0
    state.maxBloomUntil = 0
    state.lastTime = 0
    return false
  }

  const dt = state.lastTime > 0 ? Math.min(0.05, Math.max(0.001, (now - state.lastTime) / 1000)) : 1 / 60
  state.lastTime = now

  const drifting = pointerInside || now < state.settleDriftUntil
  const t = now * 0.001
  const { homeX, homeY, posX, posY, velX, velY, phase, bloomStart, bloomUntil, bloomFromX, bloomFromY, dragNode } = state
  let anyMoving = false

  for (let i = 0; i < n; i++) {
    if (i === dragNode) {
      posX[i] = state.dragX
      posY[i] = state.dragY
      velX[i] = 0
      velY[i] = 0
      anyMoving = true
      continue
    }

    let tx = homeX[i]!
    let ty = homeY[i]!
    if (drifting) {
      const p = phase[i]!
      tx += Math.cos(t * 0.85 + p) * DRIFT_AMP
      ty += Math.sin(t * 0.65 + p * 1.37) * DRIFT_AMP
    }

    const bUntil = bloomUntil[i]!
    if (bUntil > now) {
      anyMoving = true
      const elapsed = now - bloomStart[i]!
      if (elapsed < BLOOM_MOVE_MS) {
        const u = Math.max(0, elapsed / BLOOM_MOVE_MS)
        const inv = 1 - u
        const ease = 1 - inv * inv * inv
        const fx = bloomFromX[i]!
        const fy = bloomFromY[i]!
        posX[i] = fx + (tx - fx) * ease
        posY[i] = fy + (ty - fy) * ease
        velX[i] = 0
        velY[i] = 0
        continue
      }
    }

    const px0 = posX[i]!
    const py0 = posY[i]!
    const vx0 = velX[i]!
    const vy0 = velY[i]!
    let vx = vx0 + ((tx - px0) * SPRING_K - vx0 * SPRING_DAMP) * dt
    let vy = vy0 + ((ty - py0) * SPRING_K - vy0 * SPRING_DAMP) * dt
    let px = px0 + vx * dt
    let py = py0 + vy * dt

    if (!drifting) {
      if (Math.abs(tx - px) < SETTLE_EPS && Math.abs(ty - py) < SETTLE_EPS && Math.abs(vx) < SETTLE_EPS && Math.abs(vy) < SETTLE_EPS) {
        px = tx
        py = ty
        vx = 0
        vy = 0
      } else {
        anyMoving = true
      }
    }

    posX[i] = px
    posY[i] = py
    velX[i] = vx
    velY[i] = vy
  }

  const keepGoing = drifting || dragNode >= 0 || now < state.maxBloomUntil || anyMoving
  if (!keepGoing) state.lastTime = 0
  return keepGoing
}

/** Parses #rgb, #rrggbb, rgb(...) or rgba(...) into [r, g, b]. */
export function parseColorRgb(color: string): [number, number, number] {
  const s = color.trim()
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3) {
      return [
        parseInt(hex[0]! + hex[0]!, 16) || 0,
        parseInt(hex[1]! + hex[1]!, 16) || 0,
        parseInt(hex[2]! + hex[2]!, 16) || 0,
      ]
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) || 0,
        parseInt(hex.slice(2, 4), 16) || 0,
        parseInt(hex.slice(4, 6), 16) || 0,
      ]
    }
  }
  const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s)
  if (m) return [Math.round(Number(m[1])), Math.round(Number(m[2])), Math.round(Number(m[3]))]
  return [154, 154, 160]
}

/** Pre-renders a soft radial glow dot once per concrete CSS color and reuses it via drawImage. */
export function getGlowSprite(cache: Map<string, HTMLCanvasElement>, color: string): HTMLCanvasElement {
  const hit = cache.get(color)
  if (hit) return hit
  const canvas = document.createElement('canvas')
  canvas.width = SPRITE_SIZE
  canvas.height = SPRITE_SIZE
  const ctx = canvas.getContext('2d')
  if (ctx) {
    const [r, g, b] = parseColorRgb(color)
    const half = SPRITE_SIZE / 2
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half)
    grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 1)`)
    grad.addColorStop(0.28, `rgba(${r}, ${g}, ${b}, 0.92)`)
    grad.addColorStop(0.48, `rgba(${r}, ${g}, ${b}, 0.30)`)
    grad.addColorStop(0.76, `rgba(${r}, ${g}, ${b}, 0.08)`)
    grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE)
  }
  cache.set(color, canvas)
  return canvas
}

/** Pre-renders a single repeating dot-grid tile in the theme's border color. */
export function createDotGridPattern(ctx: CanvasRenderingContext2D, color: string): CanvasPattern | null {
  const tile = document.createElement('canvas')
  tile.width = DOT_GRID_STEP
  tile.height = DOT_GRID_STEP
  const tctx = tile.getContext('2d')
  if (!tctx) return null
  tctx.fillStyle = color
  tctx.beginPath()
  tctx.arc(DOT_GRID_STEP / 2, DOT_GRID_STEP / 2, 1, 0, Math.PI * 2)
  tctx.fill()
  return ctx.createPattern(tile, 'repeat')
}

/** Returns at most `cap` nodes nearest to the graph center for offscreen keyboard navigation. */
export function nearestNodesToCenter(
  nodes: readonly GraphNode[],
  x: Float64Array,
  y: Float64Array,
  cap = A11Y_NODE_CAP,
): GraphNode[] {
  const n = Math.min(nodes.length, x.length, y.length)
  if (n === 0) return []
  let cx = 0
  let cy = 0
  for (let i = 0; i < n; i++) {
    cx += x[i]!
    cy += y[i]!
  }
  cx /= n
  cy /= n
  const order = new Array<number>(n)
  const dist2 = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    order[i] = i
    const dx = x[i]! - cx
    const dy = y[i]! - cy
    dist2[i] = dx * dx + dy * dy
  }
  order.sort((a, b) => dist2[a]! - dist2[b]!)
  const out: GraphNode[] = []
  const limit = Math.min(cap, n)
  for (let i = 0; i < limit; i++) out.push(nodes[order[i]!]!)
  return out
}

/** Extracts the first few plain-text lines of a Markdown note for the source card quote. */
export function extractExcerpt(markdown: string): string {
  const stripped = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  const rawLines = stripped.split(/\r?\n/)
  const kept: string[] = []
  let skippedTitle = false
  for (const raw of rawLines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (!skippedTitle && kept.length === 0 && /^#\s+/.test(trimmed)) {
      skippedTitle = true
      continue
    }
    const clean = trimmed
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim()
    if (!clean) continue
    kept.push(clean)
    if (kept.length >= 3) break
  }
  const joined = kept.join('\n')
  return joined.length > 220 ? `${joined.slice(0, 219).trimEnd()}…` : joined
}
