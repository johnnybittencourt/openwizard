// Brain graph on a canvas: Clássico (force layout) and Vivo (soft glowing dots, springs, gentle on-demand drift, source card).
// Frames are on demand: the loop stops once settled/idle, and never runs while hidden or off screen.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import { filterGraph, parseGraphQuery } from '../../../shared/graph/filter.js'
import { createFrameLoop, type FrameLoop } from '../../../shared/graph/frameLoop.js'
import { assignGroups } from '../../../shared/graph/groups.js'
import { ForceSimulation } from '../../../shared/graph/simulation.js'
import { DEFAULT_GRAPH_SETTINGS, type GraphLink, type GraphNode, type GraphNodeKind, type GraphSettings } from '../../../shared/graph/types.js'
import { useT } from '../i18n.js'
import { BrainIcon, ListIcon, SlidersIcon, XIcon } from '../icons.js'
import { usePrefs } from '../prefs.js'
import { GraphSettingsPanel } from './GraphSettingsPanel.js'
import {
  BLOOM_DURATION_MS,
  DOT_GRID_STEP,
  createDotGridPattern,
  createLivingState,
  extractExcerpt,
  getGlowSprite,
  nearestNodesToCenter,
  stepLiving,
  syncLivingHomes,
  syncLivingNodes,
} from './living.js'
import './graph.css'

// ponytail: default collapsed everywhere; size-based default if people ask.
const LEGEND_KEY = 'ow.graph.legendOpen'
function readLegendOpen(): boolean {
  try { return localStorage.getItem(LEGEND_KEY) === '1' } catch { return false }
}

interface Palette {
  kinds: Record<GraphNodeKind, string>
  link: string
  label: string
  border: string
  bg: string
}

/** Theme CSS variables to concrete colors (var() is not valid in canvas). */
function readPalette(host: HTMLElement): Palette {
  const probe = document.createElement('span')
  host.appendChild(probe)
  const read = (token: string) => ((probe.style.color = `var(${token})`), getComputedStyle(probe).color)
  const palette = {
    kinds: { note: read('--graph-node'), unresolved: read('--graph-unresolved') },
    link: read('--graph-link'),
    label: read('--graph-label'),
    border: read('--border-strong'),
    bg: read('--bg-app'),
  }
  probe.remove()
  return palette
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const LINK_ALPHA = 0.35
const FADED_ALPHA = 0.06
const LIVING_DIM_ALPHA = 0.25
const LABEL_NODE_CAP = 1500
const isLivingStyle = (s: GraphSettings) => s.style !== 'classic'

function useStable<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn)
  ref.current = fn
  return useCallback((...a: A) => ref.current(...a), [])
}

export function GraphView(props: {
  nodes: readonly GraphNode[]
  links: readonly GraphLink[]
  scopeKey: string
  initialSettings: GraphSettings
  onSettingsChange(s: GraphSettings): void
  onOpen(id: string): void
  loadNoteText?(path: string): Promise<string | null>
}) {
  const { nodes, links, scopeKey, onSettingsChange, loadNoteText } = props
  const t = useT()
  const { resolvedMotion } = usePrefs()
  const [settings, setSettings] = useState(props.initialSettings)
  const [panelOpen, setPanelOpen] = useState(false)
  const [legendOpen, setLegendOpen] = useState(readLegendOpen)
  const [isolated, setIsolated] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedExcerpt, setSelectedExcerpt] = useState<string | null>(null)
  const [a11yNodes, setA11yNodes] = useState<readonly GraphNode[]>([])
  const reducedMotion = useRef(resolvedMotion === 'reduce')
  reducedMotion.current = resolvedMotion === 'reduce'
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const onOpenRef = useRef(props.onOpen)
  onOpenRef.current = props.onOpen
  const excerptCache = useRef(new Map<string, string | null>())

  // Mutable scene state, read by the draw loop.
  const scene = useRef({
    sim: null as ForceSimulation | null,
    nodes: [] as GraphNode[],
    index: new Map<string, number>(),
    adj: [] as number[][],
    edges: [] as [number, number][],
    edgeSrc: new Int32Array(0),
    edgeDst: new Int32Array(0),
    colors: [] as readonly (string | undefined)[],
    group: new Int32Array(0) as Int32Array,
    near: new Uint8Array(0),
    isolated: -1,
    selected: -1,
    loop: null as FrameLoop | null,
    palette: null as Palette | null,
    font: '11px system-ui, sans-serif',
    sprites: new Map<string, HTMLCanvasElement>(),
    dotPattern: null as CanvasPattern | null,
    living: createLivingState(),
    pointerInside: false,
    k: 1, tx: 0, ty: 0, w: 0, h: 0,
    hover: -1,
    userMoved: false,
    fitted: false,
  })

  const livingMode = isLivingStyle(settings)

  const changeSettings = useStable((patch: Partial<GraphSettings>) => {
    const next = { ...settingsRef.current, ...patch }
    settingsRef.current = next
    setSettings(next)
    onSettingsChange(next)
  })

  // The search rebuilds the layout, so typing waits for a pause.
  const [search, setSearch] = useState(settings.search)
  useEffect(() => {
    const id = setTimeout(() => setSearch(settings.search), 150)
    return () => clearTimeout(id)
  }, [settings.search])
  const view = filterGraph({ nodes, links }, { search, showOrphans: settings.showOrphans })
  const viewRef = useRef(view)
  viewRef.current = view
  const viewKey = `${view.nodes.map((n) => n.id).join('\u0000')}|${view.links.map((l) => `${l.source}>${l.target}`).join('\u0000')}`

  const groups = assignGroups(view.nodes, settings.colorGroups, settings.colorGroups.map((g) => parseGraphQuery(g.query)), settings.groupColors[scopeKey])
  const groupsRef = useRef(groups)
  groupsRef.current = groups

  const refreshA11y = useStable(() => {
    const s = scene.current
    if (!s.sim) return setA11yNodes([])
    const x = s.living.n === s.nodes.length ? s.living.homeX : s.sim.x
    const y = s.living.n === s.nodes.length ? s.living.homeY : s.sim.y
    setA11yNodes(nearestNodesToCenter(s.nodes, x, y))
  })

  const frame = useStable(() => {
    const s = scene.current
    const sim = s.sim
    if (isLivingStyle(settingsRef.current)) {
      const now = performance.now()
      let simRunning = false
      if (sim && !sim.settled) {
        if (reducedMotion.current) sim.settle()
        else sim.tick()
        syncLivingHomes(s.living, sim, now, reducedMotion.current)
        if (!s.userMoved && s.living.dragNode < 0) fit() // the layout still spreads: keep all of it in view
        if (sim.settled) {
          refreshA11y()
        } else {
          simRunning = true
        }
      } else if (sim && !s.living.frozen) {
        syncLivingHomes(s.living, sim, now, reducedMotion.current)
      }
      const livingRunning = stepLiving(s.living, now, s.pointerInside, reducedMotion.current)
      drawLiving(now)
      return simRunning || livingRunning
    }
    if (sim && !sim.settled) {
      sim.tick()
      if (!s.userMoved && sim.pinned < 0) fit()
    }
    drawClassic()
    return sim !== null && !sim.settled
  })
  const loop = () => (scene.current.loop ??= createFrameLoop(frame, (cb) => requestAnimationFrame(cb), (id) => cancelAnimationFrame(id)))
  const schedule = useStable(() => loop().request())

  const selectNode = useStable((id: string | null) => {
    const s = scene.current
    s.selected = id === null ? -1 : (s.index.get(id) ?? -1)
    setSelectedId(s.selected >= 0 ? id : null)
    schedule()
  })

  const setGroupColor = (name: string, color: string) => {
    const set = settingsRef.current
    if (set.colorGroups.some((g) => g.query === name)) return changeSettings({ colorGroups: set.colorGroups.map((g) => (g.query === name ? { ...g, color } : g)) })
    changeSettings({ groupColors: { ...set.groupColors, [scopeKey]: { ...set.groupColors[scopeKey], [name]: color } } })
  }

  function fit() {
    const s = scene.current
    const sim = s.sim
    if (!sim || sim.n === 0 || s.w === 0) return
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (let i = 0; i < sim.n; i++) {
      x0 = Math.min(x0, sim.x[i]!)
      x1 = Math.max(x1, sim.x[i]!)
      y0 = Math.min(y0, sim.y[i]!)
      y1 = Math.max(y1, sim.y[i]!)
    }
    const pad = 60
    s.k = clamp(Math.min(s.w / (x1 - x0 + pad * 2 || 1), s.h / (y1 - y0 + pad * 2 || 1)), 0.02, 2)
    s.tx = s.w / 2 - ((x0 + x1) / 2) * s.k
    s.ty = s.h / 2 - ((y0 + y1) / 2) * s.k
    s.fitted = true
  }

  const screenRadius = (i: number) => Math.max(1.5, (3 + Math.sqrt(scene.current.sim!.degreeOf(i)) * 2.2) * settingsRef.current.nodeSizeMultiplier * Math.sqrt(scene.current.k))

  function drawClassic() {
    const s = scene.current
    const canvas = canvasRef.current
    const sim = s.sim
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx || !s.palette) return
    const set = settingsRef.current
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, s.w, s.h)
    if (!sim) return
    const { k, tx, ty, hover, adj, near, group, isolated: iso } = s
    const sx = (i: number) => sim.x[i]! * k + tx
    const sy = (i: number) => sim.y[i]! * k + ty
    // Hover lights its neighbours; an isolated legend group lights its members.
    near.fill(0)
    if (hover >= 0) {
      near[hover] = 1
      for (const j of adj[hover]!) near[j] = 1
    } else if (iso >= 0) for (let i = 0; i < sim.n; i++) if (group[i] === iso) near[i] = 1
    const dim = hover >= 0 || iso >= 0
    const lit = (a: number, b: number) => (hover >= 0 ? a === hover || b === hover : near[a] === 1 && near[b] === 1)

    const lw = Math.max(0.5, set.lineSizeMultiplier * Math.min(1.5, Math.sqrt(k)))
    ctx.lineWidth = lw
    ctx.strokeStyle = s.palette.link
    ctx.globalAlpha = dim ? FADED_ALPHA : LINK_ALPHA
    ctx.beginPath()
    for (const [a, b] of s.edges) {
      if (dim && lit(a, b)) continue
      ctx.moveTo(sx(a), sy(a))
      ctx.lineTo(sx(b), sy(b))
    }
    ctx.stroke()
    if (dim) {
      ctx.globalAlpha = hover >= 0 ? 0.9 : LINK_ALPHA * 2
      ctx.strokeStyle = hover >= 0 ? (s.colors[hover] ?? s.palette.label) : s.palette.link
      ctx.beginPath()
      for (const [a, b] of s.edges) {
        if (!lit(a, b)) continue
        ctx.moveTo(sx(a), sy(a))
        ctx.lineTo(sx(b), sy(b))
      }
      ctx.stroke()
    }

    if (set.showArrow) {
      ctx.fillStyle = s.palette.link
      for (const [a, b] of s.edges) {
        const dx = sx(b) - sx(a)
        const dy = sy(b) - sy(a)
        const len = Math.hypot(dx, dy)
        if (len < 1) continue
        const ux = dx / len
        const uy = dy / len
        const tipX = sx(b) - ux * screenRadius(b)
        const tipY = sy(b) - uy * screenRadius(b)
        const size = 4 + lw * 2
        ctx.globalAlpha = dim && !lit(a, b) ? FADED_ALPHA : LINK_ALPHA * 2
        ctx.beginPath()
        ctx.moveTo(tipX, tipY)
        ctx.lineTo(tipX - ux * size - uy * size * 0.5, tipY - uy * size + ux * size * 0.5)
        ctx.lineTo(tipX - ux * size + uy * size * 0.5, tipY - uy * size - ux * size * 0.5)
        ctx.fill()
      }
    }

    for (let i = 0; i < sim.n; i++) {
      ctx.globalAlpha = dim && near[i] !== 1 ? 0.15 : 1
      ctx.fillStyle = s.colors[i] ?? s.palette.kinds[s.nodes[i]!.kind]
      ctx.beginPath()
      ctx.arc(sx(i), sy(i), screenRadius(i), 0, Math.PI * 2)
      ctx.fill()
    }

    // Labels fade in with zoom; the hovered node always shows its name. A subtle background halo keeps edges behind text.
    ctx.font = s.font
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 3.5
    ctx.strokeStyle = s.palette.bg
    ctx.fillStyle = s.palette.label
    const fade = sim.n > LABEL_NODE_CAP && k < 1 ? 0 : clamp(Math.log2(k) + set.textFadeMultiplier + 1, 0, 1)
    if (fade >= 0.03 || hover >= 0)
      for (let i = 0; i < sim.n; i++) {
        const alpha = i === hover ? 1 : dim ? (near[i] === 1 ? fade : 0) : fade
        if (alpha < 0.03) continue
        const x = sx(i)
        const y = sy(i)
        if (x < -50 || y < -20 || x > s.w + 50 || y > s.h + 20) continue
        const tyPos = y + screenRadius(i) + 2
        ctx.globalAlpha = alpha
        ctx.strokeText(s.nodes[i]!.label, x, tyPos)
        ctx.fillText(s.nodes[i]!.label, x, tyPos)
      }
    ctx.globalAlpha = 1
  }

  function drawLiving(now: number) {
    const s = scene.current
    const canvas = canvasRef.current
    const sim = s.sim
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx || !s.palette) return
    const set = settingsRef.current
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, s.w, s.h)

    // Faint dot-grid background in the theme's border color.
    if (!s.dotPattern) s.dotPattern = createDotGridPattern(ctx, s.palette.border)
    if (s.dotPattern) {
      const ox = ((s.tx % DOT_GRID_STEP) + DOT_GRID_STEP) % DOT_GRID_STEP
      const oy = ((s.ty % DOT_GRID_STEP) + DOT_GRID_STEP) % DOT_GRID_STEP
      ctx.save()
      ctx.fillStyle = s.dotPattern
      ctx.translate(ox, oy)
      ctx.fillRect(-ox, -oy, s.w + DOT_GRID_STEP, s.h + DOT_GRID_STEP)
      ctx.restore()
    }

    if (!sim || sim.n === 0) return
    const { k, tx, ty, w, h, hover, selected, adj, near, group, isolated: iso, edgeSrc, edgeDst, living } = s
    const posX = living.posX
    const posY = living.posY
    const bloomUntil = living.bloomUntil
    const n = sim.n
    const edgeCount = edgeSrc.length
    const focus = selected >= 0 ? selected : hover

    near.fill(0)
    if (focus >= 0) {
      near[focus] = 1
      const neighbours = adj[focus]
      if (neighbours) {
        for (let m = 0; m < neighbours.length; m++) near[neighbours[m]!] = 1
      }
    } else if (iso >= 0) {
      for (let i = 0; i < n; i++) if (group[i] === iso) near[i] = 1
    }
    const dim = focus >= 0 || iso >= 0
    const sqrtK = Math.sqrt(k)
    const sizeMul = set.nodeSizeMultiplier

    // Thin curved links following the nodes (viewport-culled, zero per-frame allocations).
    const baseLw = Math.max(0.5, set.lineSizeMultiplier * Math.min(1.3, sqrtK) * 0.85)
    ctx.lineWidth = baseLw
    ctx.strokeStyle = s.palette.link
    ctx.globalAlpha = dim ? 0.08 : 0.28
    ctx.beginPath()
    for (let e = 0; e < edgeCount; e++) {
      const a = edgeSrc[e]!
      const b = edgeDst[e]!
      const isLit = focus >= 0 ? a === focus || b === focus : iso >= 0 && near[a] === 1 && near[b] === 1
      if (dim && isLit) continue
      const ax = posX[a]! * k + tx
      const ay = posY[a]! * k + ty
      const bx = posX[b]! * k + tx
      const by = posY[b]! * k + ty
      if ((ax < -40 && bx < -40) || (ax > w + 40 && bx > w + 40) || (ay < -40 && by < -40) || (ay > h + 40 && by > h + 40)) continue
      const dx = bx - ax
      const dy = by - ay
      const dist = Math.hypot(dx, dy) || 1
      const bend = Math.min(26, dist * 0.14) * ((e & 1) === 0 ? 1 : -1)
      ctx.moveTo(ax, ay)
      ctx.quadraticCurveTo((ax + bx) * 0.5 - (dy / dist) * bend, (ay + by) * 0.5 + (dx / dist) * bend, bx, by)
    }
    ctx.stroke()

    if (dim) {
      ctx.lineWidth = Math.max(1, set.lineSizeMultiplier * Math.min(1.6, sqrtK))
      ctx.strokeStyle = focus >= 0 ? (s.colors[focus] ?? s.palette.kinds[s.nodes[focus]!.kind]) : s.palette.link
      ctx.globalAlpha = focus >= 0 ? 0.85 : 0.65
      ctx.beginPath()
      for (let e = 0; e < edgeCount; e++) {
        const a = edgeSrc[e]!
        const b = edgeDst[e]!
        const isLit = focus >= 0 ? a === focus || b === focus : near[a] === 1 && near[b] === 1
        if (!isLit) continue
        const ax = posX[a]! * k + tx
        const ay = posY[a]! * k + ty
        const bx = posX[b]! * k + tx
        const by = posY[b]! * k + ty
        if ((ax < -40 && bx < -40) || (ax > w + 40 && bx > w + 40) || (ay < -40 && by < -40) || (ay > h + 40 && by > h + 40)) continue
        const dx = bx - ax
        const dy = by - ay
        const dist = Math.hypot(dx, dy) || 1
        const bend = Math.min(26, dist * 0.14) * ((e & 1) === 0 ? 1 : -1)
        ctx.moveTo(ax, ay)
        ctx.quadraticCurveTo((ax + bx) * 0.5 - (dy / dist) * bend, (ay + by) * 0.5 + (dx / dist) * bend, bx, by)
      }
      ctx.stroke()
    }

    if (set.showArrow) {
      ctx.fillStyle = s.palette.link
      const arrowSize = 4 + baseLw * 2
      for (let e = 0; e < edgeCount; e++) {
        const a = edgeSrc[e]!
        const b = edgeDst[e]!
        const ax = posX[a]! * k + tx
        const ay = posY[a]! * k + ty
        const bx = posX[b]! * k + tx
        const by = posY[b]! * k + ty
        if (bx < -20 || bx > w + 20 || by < -20 || by > h + 20) continue
        const dx = bx - ax
        const dy = by - ay
        const dist = Math.hypot(dx, dy)
        if (dist < 1) continue
        const bend = Math.min(26, dist * 0.14) * ((e & 1) === 0 ? 1 : -1)
        const cx = (ax + bx) * 0.5 - (dy / dist) * bend
        const cy = (ay + by) * 0.5 + (dx / dist) * bend
        const txDir = bx - cx
        const tyDir = by - cy
        const tLen = Math.hypot(txDir, tyDir) || 1
        const ux = txDir / tLen
        const uy = tyDir / tLen
        const rB = Math.max(2, (3.2 + Math.sqrt(sim.degreeOf(b)) * 2.1) * sizeMul * sqrtK)
        const tipX = bx - ux * (rB + 1)
        const tipY = by - uy * (rB + 1)
        const isLit = focus >= 0 ? a === focus || b === focus : iso >= 0 && near[a] === 1 && near[b] === 1
        ctx.globalAlpha = dim && !isLit ? 0.08 : 0.6
        ctx.beginPath()
        ctx.moveTo(tipX, tipY)
        ctx.lineTo(tipX - ux * arrowSize - uy * arrowSize * 0.5, tipY - uy * arrowSize + ux * arrowSize * 0.5)
        ctx.lineTo(tipX - ux * arrowSize + uy * arrowSize * 0.5, tipY - uy * arrowSize - ux * arrowSize * 0.5)
        ctx.fill()
      }
    }

    // Soft glowing dots: pre-rendered radial-gradient sprites drawn with drawImage, skipped outside viewport.
    for (let i = 0; i < n; i++) {
      const x = posX[i]! * k + tx
      const y = posY[i]! * k + ty
      const coreR = Math.max(2, (3.2 + Math.sqrt(sim.degreeOf(i)) * 2.1) * sizeMul * sqrtK)
      const glowR = coreR * 3.0
      if (x < -glowR || x > w + glowR || y < -glowR || y > h + glowR) continue
      const color = s.colors[i] ?? s.palette.kinds[s.nodes[i]!.kind]
      const sprite = getGlowSprite(s.sprites, color)
      const alpha = dim && near[i] !== 1 ? LIVING_DIM_ALPHA : 1
      const bUntil = bloomUntil[i]!
      if (bUntil > now) {
        const remain = Math.max(0, (bUntil - now) / BLOOM_DURATION_MS)
        const haloR = glowR * (1.2 + (1 - remain) * 0.9)
        ctx.globalAlpha = alpha * remain * 0.75
        ctx.drawImage(sprite, x - haloR, y - haloR, haloR * 2, haloR * 2)
      }
      if (i === selected) {
        const selR = glowR * 1.4
        ctx.globalAlpha = 0.55
        ctx.drawImage(sprite, x - selR, y - selR, selR * 2, selR * 2)
      }
      ctx.globalAlpha = alpha
      ctx.drawImage(sprite, x - glowR, y - glowR, glowR * 2, glowR * 2)
    }

    // Labels: fade in with zoom; selected and hovered nodes always show their titles. Halo keeps edges off text.
    ctx.font = s.font
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 3.5
    ctx.strokeStyle = s.palette.bg
    ctx.fillStyle = s.palette.label
    const fade = n > LABEL_NODE_CAP && k < 1 ? 0 : clamp(Math.log2(k) + set.textFadeMultiplier + 1, 0, 1)
    if (fade >= 0.03 || focus >= 0) {
      for (let i = 0; i < n; i++) {
        const isFocus = i === selected || i === hover
        const alpha = isFocus ? 1 : dim ? (near[i] === 1 ? Math.max(fade, 0.75) : 0) : fade
        if (alpha < 0.03) continue
        const x = posX[i]! * k + tx
        const y = posY[i]! * k + ty
        if (x < -60 || y < -24 || x > w + 60 || y > h + 24) continue
        const coreR = Math.max(2, (3.2 + Math.sqrt(sim.degreeOf(i)) * 2.1) * sizeMul * sqrtK)
        const tyPos = y + coreR + 4
        ctx.globalAlpha = alpha
        ctx.strokeText(s.nodes[i]!.label, x, tyPos)
        ctx.fillText(s.nodes[i]!.label, x, tyPos)
      }
    }
    ctx.globalAlpha = 1
  }

  // Clear cached excerpts when switching scopes.
  useEffect(() => {
    excerptCache.current.clear()
    setSelectedId(null)
    setSelectedExcerpt(null)
    scene.current.selected = -1
  }, [scopeKey])

  // Rebuild the simulation when the visible graph changes, keeping old positions.
  useEffect(() => {
    const s = scene.current
    const v = viewRef.current
    const prev = s.sim
    const prevNodes = s.nodes
    const prevIndex = s.index
    const prevSelectedId = s.selected >= 0 ? s.nodes[s.selected]?.id ?? null : null
    const idx = new Map(v.nodes.map((n, i) => [n.id, i]))
    const edges: [number, number][] = []
    const adj: number[][] = v.nodes.map(() => [])
    for (const l of v.links) {
      const a = idx.get(l.source)
      const b = idx.get(l.target)
      if (a === undefined || b === undefined || a === b) continue
      edges.push([a, b])
      adj[a]!.push(b)
      adj[b]!.push(a)
    }
    const edgeSrc = new Int32Array(edges.length)
    const edgeDst = new Int32Array(edges.length)
    for (let e = 0; e < edges.length; e++) {
      edgeSrc[e] = edges[e]![0]
      edgeDst[e] = edges[e]![1]
    }
    const set = settingsRef.current
    const sim = new ForceSimulation(v.nodes.length, edges, { center: set.centerStrength, repel: set.repelStrength, link: set.linkStrength, distance: set.linkDistance, groupPull: set.groupPull })
    const g = groupsRef.current
    sim.setGroups(g.group, g.legend.length)
    if (prev) {
      v.nodes.forEach((n, i) => {
        const p = prevIndex.get(n.id)
        if (p !== undefined) (sim.x[i] = prev.x[p]!), (sim.y[i] = prev.y[p]!)
      })
      sim.alpha = 0.3
    }
    const nextSelected = prevSelectedId !== null ? (idx.get(prevSelectedId) ?? -1) : -1
    Object.assign(s, { sim, nodes: [...v.nodes], index: idx, adj, edges, edgeSrc, edgeDst, near: new Uint8Array(v.nodes.length), hover: -1, selected: nextSelected })
    if (nextSelected < 0 && prevSelectedId !== null) setSelectedId(null)
    if (!prev || !s.fitted) {
      // First layout: settle off-screen (bounded) so the first frame is already usable.
      const t0 = performance.now()
      for (let i = 0; i < (reducedMotion.current ? 400 : 60); i++) {
        if (!reducedMotion.current && performance.now() - t0 > 120) break
        sim.tick()
      }
      if (reducedMotion.current) sim.settle()
      s.userMoved = false
      fit()
    } else if (reducedMotion.current) sim.settle()
    syncLivingNodes(s.living, sim, s.nodes, prevNodes, prevIndex, adj, performance.now(), reducedMotion.current)
    refreshA11y()
    schedule()
  }, [viewKey, refreshA11y, schedule])

  // Colors from groups; separate so editing a group does not rebuild the layout.
  useEffect(() => {
    const s = scene.current
    const g = groupsRef.current
    if (s.sim?.n === g.group.length) {
      const regrouped = s.group.length !== g.group.length || s.group.some((v, i) => v !== g.group[i])
      s.sim.setGroups(g.group, g.legend.length)
      if (regrouped && s.group.length > 0) {
        s.sim.reheat(0.3)
        s.living.frozen = false
      }
    }
    s.colors = g.colors
    s.group = g.group
    s.isolated = isolated === null ? -1 : g.legend.findIndex((e) => e.name === isolated)
    schedule()
  }, [viewKey, settings.colorGroups, settings.groupColors, isolated, schedule])

  // Forces reheat softly, once after a slider pause.
  useEffect(() => {
    const timer = setTimeout(() => {
      const s = scene.current
      const sim = s.sim
      if (sim) {
        sim.setForces({ center: settings.centerStrength, repel: settings.repelStrength, link: settings.linkStrength, distance: settings.linkDistance, groupPull: settings.groupPull })
        s.living.frozen = false
        if (reducedMotion.current) {
          sim.settle()
          syncLivingHomes(s.living, sim, performance.now(), true)
        }
      }
      schedule()
    }, 120)
    return () => clearTimeout(timer)
  }, [settings.centerStrength, settings.repelStrength, settings.linkStrength, settings.linkDistance, settings.groupPull, schedule])

  // Style switch: sync living resting positions or clear living-only selection.
  useEffect(() => {
    const s = scene.current
    if (livingMode) {
      if (s.sim) {
        s.sim.pinned = -1
        s.living.frozen = false
        syncLivingHomes(s.living, s.sim, performance.now(), reducedMotion.current)
      }
      refreshA11y()
    } else {
      s.living.dragNode = -1
      s.selected = -1
      setSelectedId(null)
    }
    schedule()
  }, [livingMode, refreshA11y, schedule])

  // App or OS reduced-motion preference change: settle immediately and redraw once.
  useEffect(() => {
    const s = scene.current
    if (resolvedMotion === 'reduce' && s.sim) {
      if (!s.sim.settled) s.sim.settle()
      syncLivingHomes(s.living, s.sim, performance.now(), true)
    }
    schedule()
  }, [resolvedMotion, schedule])

  useEffect(schedule, [settings.showArrow, settings.nodeSizeMultiplier, settings.lineSizeMultiplier, settings.textFadeMultiplier, schedule])

  // Load note excerpt for the selected node in Vivo mode.
  const selectedNode = livingMode && selectedId !== null ? (view.nodes.find((n) => n.id === selectedId) ?? null) : null
  const selectedPath = selectedNode?.path ?? null
  useEffect(() => {
    if (!livingMode || !selectedPath) {
      setSelectedExcerpt(null)
      return
    }
    if (excerptCache.current.has(selectedPath)) {
      setSelectedExcerpt(excerptCache.current.get(selectedPath) ?? null)
      return
    }
    if (!loadNoteText) {
      setSelectedExcerpt(null)
      return
    }
    let live = true
    setSelectedExcerpt(null)
    void loadNoteText(selectedPath).then((content) => {
      const excerpt = content ? extractExcerpt(content) || null : null
      excerptCache.current.set(selectedPath, excerpt)
      if (live) setSelectedExcerpt(excerpt)
    })
    return () => {
      live = false
    }
  }, [livingMode, selectedPath, loadNoteText])

  // Canvas size, theme colors, visibility, wheel and keyboard.
  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return
    const s = scene.current
    const refreshPalette = () => {
      s.palette = readPalette(wrap)
      s.font = `11px ${getComputedStyle(canvas).fontFamily || 'system-ui, sans-serif'}`
      s.sprites.clear()
      s.dotPattern = null
      schedule()
    }
    refreshPalette()
    const theme = new MutationObserver(refreshPalette)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    const resize = new ResizeObserver(() => {
      const r = wrap.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      s.w = r.width
      s.h = r.height
      canvas.width = Math.max(1, Math.round(r.width * dpr))
      canvas.height = Math.max(1, Math.round(r.height * dpr))
      // A new size shows the whole graph again, whatever the person had zoomed into.
      s.userMoved = false
      fit()
      schedule()
    })
    resize.observe(wrap)
    // No frames while the page is hidden or the graph is off screen.
    let onScreen = true
    const syncVisible = () => {
      const visible = onScreen && !document.hidden
      if (!visible) s.living.lastTime = 0
      loop().setVisible(visible)
    }
    document.addEventListener('visibilitychange', syncVisible)
    const intersection = new IntersectionObserver((entries) => ((onScreen = entries.some((e) => e.isIntersecting)), syncVisible()))
    intersection.observe(wrap)
    const zoomAt = (px: number, py: number, factor: number) => {
      const nk = clamp(s.k * factor, 0.02, 12)
      s.tx = px - ((px - s.tx) / s.k) * nk
      s.ty = py - ((py - s.ty) / s.k) * nk
      s.k = nk
      s.userMoved = true
      schedule()
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = canvas.getBoundingClientRect()
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)))
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    const onKey = (e: KeyboardEvent) => {
      const step = e.shiftKey ? 120 : 40
      if (e.key === 'Escape' && s.selected >= 0) return e.preventDefault(), selectNode(null)
      if (e.key === 'ArrowLeft') s.tx += step
      else if (e.key === 'ArrowRight') s.tx -= step
      else if (e.key === 'ArrowUp') s.ty += step
      else if (e.key === 'ArrowDown') s.ty -= step
      else if (e.key === '+' || e.key === '=') return e.preventDefault(), zoomAt(s.w / 2, s.h / 2, 1.25)
      else if (e.key === '-' || e.key === '_') return e.preventDefault(), zoomAt(s.w / 2, s.h / 2, 0.8)
      else if (e.key === '0') return e.preventDefault(), (s.userMoved = false), fit(), schedule()
      else return
      e.preventDefault()
      s.userMoved = true
      schedule()
    }
    canvas.addEventListener('keydown', onKey)
    return () => {
      theme.disconnect()
      resize.disconnect()
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('keydown', onKey)
      document.removeEventListener('visibilitychange', syncVisible)
      intersection.disconnect()
      s.loop?.cancel()
    }
  }, [schedule, frame, selectNode])

  // Pointer: hover, click/select, node drag, background pan, pinch.
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const gesture = useRef({ node: -1, moved: 0, pinch: 0, startX: 0, startY: 0 })
  const at = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const hit = (px: number, py: number) => {
    const s = scene.current
    const sim = s.sim
    if (!sim) return -1
    const living = isLivingStyle(settingsRef.current)
    const xs = living ? s.living.posX : sim.x
    const ys = living ? s.living.posY : sim.y
    const pad = living ? 4 : 2
    for (let i = sim.n - 1; i >= 0; i--) {
      const r = screenRadius(i) + pad
      const dx = xs[i]! * s.k + s.tx - px
      const dy = ys[i]! * s.k + s.ty - py
      if (dx * dx + dy * dy <= r * r) return i
    }
    return -1
  }
  const onPointerEnter = () => {
    scene.current.pointerInside = true
    if (isLivingStyle(settingsRef.current) && !reducedMotion.current) schedule()
  }
  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    e.currentTarget.focus()
    const p = at(e)
    pointers.current.set(e.pointerId, p)
    const g = gesture.current
    Object.assign(g, { moved: 0, startX: p.x, startY: p.y })
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      g.pinch = Math.hypot(a!.x - b!.x, a!.y - b!.y)
      g.node = -1
      return
    }
    g.node = hit(p.x, p.y)
  }
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const s = scene.current
    const sim = s.sim
    const living = isLivingStyle(settingsRef.current)
    s.pointerInside = true
    const p = at(e)
    const last = pointers.current.get(e.pointerId)
    const g = gesture.current
    if (!last) {
      const h = hit(p.x, p.y)
      if (h !== s.hover) {
        s.hover = h
        e.currentTarget.style.cursor = h >= 0 ? 'pointer' : ''
        schedule()
      } else if (living && !reducedMotion.current) {
        schedule()
      }
      return
    }
    pointers.current.set(e.pointerId, p)
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      const d = Math.hypot(a!.x - b!.x, a!.y - b!.y)
      if (g.pinch > 0) {
        const cx = (a!.x + b!.x) / 2
        const cy = (a!.y + b!.y) / 2
        const nk = clamp(s.k * (d / g.pinch), 0.02, 12)
        s.tx = cx - ((cx - s.tx) / s.k) * nk
        s.ty = cy - ((cy - s.ty) / s.k) * nk
        s.k = nk
      }
      g.pinch = d
      s.userMoved = true
      schedule()
      return
    }
    g.moved = Math.max(g.moved, Math.hypot(p.x - g.startX, p.y - g.startY))
    if (g.node >= 0 && sim) {
      if (g.moved > 4) {
        if (living) {
          // Living style: pull the node; releasing it springs back home with a small overshoot.
          s.living.dragNode = g.node
          s.living.dragX = (p.x - s.tx) / s.k
          s.living.dragY = (p.y - s.ty) / s.k
          s.hover = g.node
          schedule()
        } else {
          // Classic style: dragging holds the node under the cursor; neighbours follow through the links.
          sim.pinned = g.node
          sim.pinX = (p.x - s.tx) / s.k
          sim.pinY = (p.y - s.ty) / s.k
          sim.reheat(0.3)
          if (reducedMotion.current) sim.settle(15)
          s.hover = g.node
          schedule()
        }
      }
    } else if (g.moved > 2) {
      s.tx += p.x - last.x
      s.ty += p.y - last.y
      s.userMoved = true
      schedule()
    }
  }
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const s = scene.current
    const g = gesture.current
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) g.pinch = 0
    if (!s.sim || pointers.current.size > 0) return
    const living = isLivingStyle(settingsRef.current)
    if (g.node >= 0) {
      if (g.moved <= 4) {
        if (living) selectNode(s.nodes[g.node]!.id)
        else onOpenRef.current(s.nodes[g.node]!.id)
      } else if (living) {
        s.living.dragNode = -1
        schedule()
      } else {
        s.sim.pinned = -1
        s.sim.reheat(0.3)
        if (reducedMotion.current) s.sim.settle(60)
        schedule()
      }
    } else if (living && g.moved <= 4 && s.selected >= 0) {
      selectNode(null)
    }
    g.node = -1
  }
  const onDoubleClick = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!isLivingStyle(settingsRef.current)) return
    const p = at(e)
    const idx = hit(p.x, p.y)
    if (idx >= 0) onOpenRef.current(scene.current.nodes[idx]!.id)
  }
  const onLeave = () => {
    const s = scene.current
    const wasInside = s.pointerInside
    s.pointerInside = false
    let changed = false
    if (pointers.current.size === 0 && s.hover !== -1) {
      s.hover = -1
      changed = true
    }
    if (changed || (isLivingStyle(settingsRef.current) && wasInside && !reducedMotion.current)) schedule()
  }
  const onWrapKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && livingMode && selectedId !== null) {
      e.preventDefault()
      selectNode(null)
    }
  }

  const toggleLegend = () => setLegendOpen((v) => {
    try { localStorage.setItem(LEGEND_KEY, v ? '0' : '1') } catch { /* storage off: keep in memory */ }
    return !v
  })

  const selectedIndex = selectedNode ? view.nodes.findIndex((n) => n.id === selectedNode.id) : -1
  const selectedColor = selectedIndex >= 0
    ? (groups.colors[selectedIndex] ?? (selectedNode?.kind === 'unresolved' ? 'var(--graph-unresolved)' : 'var(--graph-node)'))
    : 'var(--graph-node)'

  return (
    <div ref={wrapRef} className="graph" data-testid="brain-graph" data-style={livingMode ? 'living' : 'classic'} onKeyDown={onWrapKeyDown}>
      <canvas ref={canvasRef} className="graph-canvas" tabIndex={0} role="img" aria-label={t('brain.graph.aria', { n: view.nodes.length })}
        onPointerEnter={onPointerEnter} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onPointerLeave={onLeave} onDoubleClick={onDoubleClick} />
      {nodes.length === 0 && (
        <div className="graph-empty">
          <BrainIcon size={28} />
          <p>{t('brain.graph.empty')}</p>
        </div>
      )}
      {livingMode && a11yNodes.length > 0 && (
        <ul className="graph-sr-list" role="list" aria-label={t('brain.graph.nodes')}>
          {a11yNodes.map((n) => (
            <li key={n.id} role="listitem">
              <button
                type="button"
                aria-pressed={selectedId === n.id}
                onClick={() => selectNode(selectedId === n.id ? null : n.id)}
                onFocus={() => {
                  const idx = scene.current.index.get(n.id)
                  if (idx !== undefined && scene.current.hover !== idx) {
                    scene.current.hover = idx
                    schedule()
                  }
                }}
                onBlur={() => {
                  if (scene.current.hover >= 0) {
                    scene.current.hover = -1
                    schedule()
                  }
                }}
              >
                {n.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="graph-gear" data-testid="graph-settings" aria-label={t('brain.graph.settings')} title={t('brain.graph.settings')} aria-expanded={panelOpen} onClick={() => setPanelOpen((v) => !v)}>
        <SlidersIcon size={14} />
      </button>
      {groups.legend.length > 0 && (
        <button type="button" className="graph-gear graph-legend-toggle" data-testid="graph-legend-toggle" aria-label={t('brain.graph.legend')} title={t('brain.graph.legend')} aria-expanded={legendOpen} onClick={toggleLegend}>
          <ListIcon size={14} />
        </button>
      )}
      {groups.legend.length > 0 && legendOpen && (
        <ul className="graph-legend" data-testid="graph-legend" aria-label={t('brain.graph.groups')}>
          {groups.legend.map((e) => {
            const active = isolated === e.name
            return (
              <li key={e.name} data-faded={(isolated !== null && !active) || undefined}>
                <label className="graph-dot" style={{ background: e.color }}>
                  <input type="color" aria-label={t('brain.graph.colorOf', { name: e.name })} value={e.color} onChange={(ev) => setGroupColor(e.name, ev.target.value)} />
                </label>
                <button type="button" aria-pressed={active} onClick={() => setIsolated(active ? null : e.name)}>
                  <span className="graph-legend-name">{e.name === 'Other' ? t('brain.graph.other') : e.name}</span>
                  <span className="graph-legend-count">{e.count}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {livingMode && selectedNode && (
        <aside className="graph-card" role="region" aria-label={selectedNode.label} data-testid="graph-source-card">
          <div className="graph-card-head">
            <span className="graph-card-meta">
              <span className="graph-card-dot" style={{ background: selectedColor }} aria-hidden="true" />
              <span className="graph-card-kind">{t(selectedNode.kind === 'note' ? 'brain.graph.kindNote' : 'brain.graph.kindUnresolved')}</span>
            </span>
            <button type="button" className="graph-x" aria-label={t('brain.graph.cardClose')} onClick={() => selectNode(null)}>
              <XIcon size={12} />
            </button>
          </div>
          <h3 className="graph-card-title">{selectedNode.label}</h3>
          {selectedExcerpt && <blockquote className="graph-card-quote">{selectedExcerpt}</blockquote>}
          {selectedNode.path && (
            <button type="button" className="btn graph-card-open" data-testid="graph-card-open" onClick={() => onOpenRef.current(selectedNode.id)}>
              {t('brain.graph.openNote')}
            </button>
          )}
        </aside>
      )}
      {panelOpen && <GraphSettingsPanel settings={settings} nodes={nodes} onChange={changeSettings} onReset={() => changeSettings({ ...DEFAULT_GRAPH_SETTINGS, groupColors: {} })} />}
    </div>
  )
}
