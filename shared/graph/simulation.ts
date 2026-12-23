// Small force simulation (d3-force style) with a Barnes-Hut quadtree for the repulsion, so 2000 nodes stay fluid.

export interface SimForces {
  /** 0..1, pull toward the origin. */
  readonly center: number
  /** 0..20, node-node repulsion. */
  readonly repel: number
  /** 0..1, spring stiffness. */
  readonly link: number
  /** 30..500, spring rest length. */
  readonly distance: number
  /** 0..1, pull toward the node's group centroid. */
  readonly groupPull?: number
}

interface Cell {
  x0: number
  y0: number
  size: number
  mass: number
  cx: number
  cy: number
  body: number
  kids: (Cell | null)[] | null
}

const ALPHA_MIN = 0.001
const ALPHA_DECAY = 1 - Math.pow(ALPHA_MIN, 1 / 300)
const VELOCITY_DECAY = 0.6
const THETA2 = 0.81
const CHARGE_UNIT = 30 // repel slider 10 -> charge 300
const MAX_DEPTH = 32
const GROUP_PULL_UNIT = 0.1

/** Weak pull toward each group's centroid so groups form islands. `sums` holds (x, y, count) per group, reused. */
export function applyGroupPull(x: Float64Array, y: Float64Array, vx: Float64Array, vy: Float64Array, group: Int32Array, sums: Float64Array, strength: number): void {
  if (strength <= 0) return
  sums.fill(0)
  for (let i = 0; i < group.length; i++) {
    const g = group[i]!
    if (g < 0) continue
    sums[g * 3]! += x[i]!
    sums[g * 3 + 1]! += y[i]!
    sums[g * 3 + 2]!++
  }
  for (let i = 0; i < group.length; i++) {
    const g = group[i]!
    if (g < 0 || sums[g * 3 + 2]! < 2) continue
    const c = sums[g * 3 + 2]!
    vx[i]! += (sums[g * 3]! / c - x[i]!) * strength
    vy[i]! += (sums[g * 3 + 1]! / c - y[i]!) * strength
  }
}

export class ForceSimulation {
  readonly n: number
  readonly x: Float64Array
  readonly y: Float64Array
  readonly vx: Float64Array
  readonly vy: Float64Array
  /** Dragged node index (held at `pinX/pinY` while dragging) or -1. */
  pinned = -1
  pinX = 0
  pinY = 0
  alpha = 1
  forces: SimForces
  private readonly src: Int32Array
  private readonly dst: Int32Array
  private readonly bias: Float64Array
  private readonly degree: Int32Array
  private group: Int32Array | null = null
  private groupSums = new Float64Array(0)

  constructor(n: number, links: readonly (readonly [number, number])[], forces: SimForces) {
    this.n = n
    this.forces = forces
    this.x = new Float64Array(n)
    this.y = new Float64Array(n)
    this.vx = new Float64Array(n)
    this.vy = new Float64Array(n)
    // Phyllotaxis start: deterministic, no coincident points.
    for (let i = 0; i < n; i++) {
      const r = 10 * Math.sqrt(0.5 + i)
      const a = i * Math.PI * (3 - Math.sqrt(5))
      this.x[i] = r * Math.cos(a)
      this.y[i] = r * Math.sin(a)
    }
    this.src = Int32Array.from(links, (l) => l[0])
    this.dst = Int32Array.from(links, (l) => l[1])
    this.degree = new Int32Array(n)
    for (let k = 0; k < this.src.length; k++) {
      this.degree[this.src[k]!]!++
      this.degree[this.dst[k]!]!++
    }
    this.bias = new Float64Array(this.src.length)
    for (let k = 0; k < this.src.length; k++) {
      const ds = this.degree[this.src[k]!]!
      const dt = this.degree[this.dst[k]!]!
      this.bias[k] = ds / (ds + dt)
    }
  }

  degreeOf(i: number): number {
    return this.degree[i]!
  }

  get settled(): boolean {
    return this.alpha < ALPHA_MIN && this.pinned < 0
  }

  /** Reheat after a force change or a drag; never snaps positions. */
  reheat(alpha = 0.5): void {
    this.alpha = Math.max(this.alpha, alpha)
  }

  /** Group index per node (-1 = none); `count` groups. */
  setGroups(group: Int32Array, count: number): void {
    this.group = group.length === this.n ? group : null
    if (this.groupSums.length < count * 3) this.groupSums = new Float64Array(count * 3)
  }

  setForces(forces: SimForces): void {
    this.forces = forces
    this.reheat(0.3)
  }

  tick(): void {
    this.alpha += (0 - this.alpha) * ALPHA_DECAY
    const { x, y, vx, vy, n, alpha } = this
    const f = this.forces
    // Links: springs with degree-weighted bias (d3 default).
    const strength = f.link * 0.5
    for (let k = 0; k < this.src.length; k++) {
      const s = this.src[k]!
      const t = this.dst[k]!
      let dx = x[t]! + vx[t]! - x[s]! - vx[s]!
      let dy = y[t]! + vy[t]! - y[s]! - vy[s]!
      let d = Math.hypot(dx, dy) || 1e-6
      d = ((d - f.distance) / d) * alpha * strength
      dx *= d
      dy *= d
      const b = this.bias[k]!
      vx[t]! -= dx * b
      vy[t]! -= dy * b
      vx[s]! += dx * (1 - b)
      vy[s]! += dy * (1 - b)
    }
    const charge = f.repel * CHARGE_UNIT
    if (charge > 0 && n > 1) {
      const root = this.buildTree()
      for (let i = 0; i < n; i++) this.repelFrom(root, i, charge * alpha)
    }
    // Center: gentle pull, scaled by distance like gravity.
    const c = f.center * alpha * 0.1
    for (let i = 0; i < n; i++) {
      vx[i]! -= x[i]! * c
      vy[i]! -= y[i]! * c
    }
    if (this.group) applyGroupPull(x, y, vx, vy, this.group, this.groupSums, (f.groupPull ?? 0) * alpha * GROUP_PULL_UNIT)
    for (let i = 0; i < n; i++) {
      if (i === this.pinned) {
        x[i] = this.pinX
        y[i] = this.pinY
        vx[i] = 0
        vy[i] = 0
        continue
      }
      vx[i]! *= VELOCITY_DECAY
      vy[i]! *= VELOCITY_DECAY
      x[i]! += vx[i]!
      y[i]! += vy[i]!
    }
  }

  /** Runs until settled (reduced motion / first layout), bounded by tick count. */
  settle(maxTicks = 400): void {
    for (let i = 0; i < maxTicks && this.alpha >= ALPHA_MIN; i++) this.tick()
  }

  private buildTree(): Cell {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < this.n; i++) {
      minX = Math.min(minX, this.x[i]!)
      maxX = Math.max(maxX, this.x[i]!)
      minY = Math.min(minY, this.y[i]!)
      maxY = Math.max(maxY, this.y[i]!)
    }
    const size = Math.max(maxX - minX, maxY - minY, 1) + 1
    const root = newCell(minX, minY, size)
    for (let i = 0; i < this.n; i++) this.insert(root, i, 0)
    accumulate(root, this.x, this.y)
    return root
  }

  private insert(cell: Cell, i: number, depth: number): void {
    if (cell.kids === null && cell.body === -1) {
      cell.body = i
      return
    }
    if (cell.kids === null) {
      if (depth >= MAX_DEPTH) return // coincident points: ignore the extra one
      const old = cell.body
      cell.body = -1
      cell.kids = [null, null, null, null]
      this.insert(cell, old, depth)
    }
    const half = cell.size / 2
    const right = this.x[i]! >= cell.x0 + half ? 1 : 0
    const down = this.y[i]! >= cell.y0 + half ? 2 : 0
    const q = right + down
    const kids = cell.kids!
    kids[q] ??= newCell(cell.x0 + (right ? half : 0), cell.y0 + (down ? half : 0), half)
    this.insert(kids[q]!, i, depth + 1)
  }

  private repelFrom(cell: Cell, i: number, k: number): void {
    if (cell.mass === 0) return
    const dx = cell.cx - this.x[i]!
    const dy = cell.cy - this.y[i]!
    const d2 = dx * dx + dy * dy
    if (cell.kids === null || (cell.size * cell.size) / (d2 || 1) < THETA2) {
      if (cell.kids === null && cell.body === i) return
      const w = (k * cell.mass) / (d2 < 1 ? 1 : d2)
      this.vx[i]! -= dx * w
      this.vy[i]! -= dy * w
      return
    }
    for (const kid of cell.kids) if (kid) this.repelFrom(kid, i, k)
  }
}

function newCell(x0: number, y0: number, size: number): Cell {
  return { x0, y0, size, mass: 0, cx: 0, cy: 0, body: -1, kids: null }
}

function accumulate(cell: Cell, x: Float64Array, y: Float64Array): void {
  if (cell.kids === null) {
    if (cell.body >= 0) {
      cell.mass = 1
      cell.cx = x[cell.body]!
      cell.cy = y[cell.body]!
    }
    return
  }
  let m = 0
  let sx = 0
  let sy = 0
  for (const kid of cell.kids) {
    if (!kid) continue
    accumulate(kid, x, y)
    m += kid.mass
    sx += kid.cx * kid.mass
    sy += kid.cy * kid.mass
  }
  cell.mass = m
  cell.cx = sx / m
  cell.cy = sy / m
}
