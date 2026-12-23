// @ts-nocheck
// Character art from openwizard.site (our own), kept verbatim so the app and the site draw the same characters.
const NS = 'http://www.w3.org/2000/svg', TAU = Math.PI * 2
const f = n => +n.toFixed(2)
const rng = seed => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))
const RM = true // static in the app: no idle motion
const defsEl = (() => {
  const s = document.createElementNS(NS, 'svg'); s.setAttribute('aria-hidden', 'true'); s.style.cssText = 'position:absolute;width:0;height:0'
  s.innerHTML = '<defs>' + "<filter id=\"soft\" x=\"-20%\" y=\"-20%\" width=\"140%\" height=\"140%\"><feGaussianBlur stdDeviation=\"1.6\"/></filter><linearGradient id=\"gBody\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#fff\" stop-opacity=\".16\"/><stop offset=\".55\" stop-color=\"#fff\" stop-opacity=\"0\"/><stop offset=\"1\" stop-color=\"#000\" stop-opacity=\".07\"/></linearGradient><linearGradient id=\"gHat\" x1=\"0\" y1=\"0\" x2=\".7\" y2=\"1\"><stop offset=\"0\" stop-color=\"#fff\" stop-opacity=\".2\"/><stop offset=\".5\" stop-color=\"#fff\" stop-opacity=\"0\"/><stop offset=\"1\" stop-color=\"#000\" stop-opacity=\".22\"/></linearGradient>" + '</defs>'; document.body.append(s); return s.firstChild
})()
const $ = () => defsEl
/* ================= avatares (protótipo aprovado: visual-openwizard.html) ================= */
function roundPoly(pts, r){
  const n = pts.length; let d = '';
  for (let i = 0; i < n; i++){
    const p0 = pts[(i - 1 + n) % n], p = pts[i], p1 = pts[(i + 1) % n];
    const a = [p[0] + (p0[0] - p[0]) * r, p[1] + (p0[1] - p[1]) * r];
    const b = [p[0] + (p1[0] - p[0]) * r, p[1] + (p1[1] - p[1]) * r];
    d += (i ? 'L' : 'M') + f(a[0]) + ' ' + f(a[1]) + 'Q' + f(p[0]) + ' ' + f(p[1]) + ' ' + f(b[0]) + ' ' + f(b[1]);
  }
  return d + 'Z';
}
function polar(cx, cy, fn, n = 120){
  let d = '';
  for (let i = 0; i < n; i++){ const t = i / n * TAU - Math.PI / 2, r = fn(t); d += (i ? 'L' : 'M') + f(cx + r * Math.cos(t)) + ' ' + f(cy + r * Math.sin(t)); }
  return d + 'Z';
}
function cloudR(C, [x0, x1, y0, y1]){
  return t => { const dx = Math.cos(t), dy = Math.sin(t); let b = 0;
    for (const [cx, cy, R] of C){ const p = dx * cx + dy * cy, q = p * p - (cx * cx + cy * cy - R * R); if (q >= 0) b = Math.max(b, p + Math.sqrt(q)); }
    const tx = dx > 0 ? x1 / dx : dx < 0 ? x0 / dx : Infinity, ty = dy > 0 ? y1 / dy : dy < 0 ? y0 / dy : Infinity;
    b = Math.max(b, Math.min(tx, ty));
    return dy > 0 ? Math.min(b, y1 / dy) : b; };
}
const star = []; for (let i = 0; i < 10; i++){ const t = i / 10 * TAU - Math.PI / 2, r = i % 2 ? 23 : 46; star.push([50 + r * Math.cos(t), 54 + r * Math.sin(t)]); }
// hat: [âncora x, y (centro da aba), largura da aba, inclinação, cone mais alto]
const SH = {
  petala:  {fy:54, sx:1,    hat:[52,17,72,10],  d:'M50 12C64 12 80 9 89 8C89.8 17 90 34 90 52C90 74 72 91 50 91C28 91 10 74 10 52C10 30 28 12 50 12Z'},
  flor:    {fy:51, sx:.95,  hat:[50,15,70,6],   d:polar(50,51,t=>29+14*Math.sqrt(.5+.5*Math.cos(6*(t+Math.PI/2))),180)},
  estrela: {fy:57, sx:.9,   hat:[50,26,62,0],   d:roundPoly(star,.36)},
  coracao: {fy:44, sx:1,    hat:[37,22,72,-8],  d:'M50 89C33 77 9 62 9 38C9 22 21 12 34 12C42 12 47.5 17 50 23C52.5 17 58 12 66 12C79 12 91 22 91 38C91 62 67 77 50 89Z'},
  nuvem:   {fy:60, sx:1.05, hat:[58,30,70,4],   d:'M25 82C13 82 6 74 6 64C6 54 13 47 23 47C22 34 32 25 44 27C49 17 60 13 69 17C79 21 85 31 82 41C91 43 95 52 94 62C93 74 85 82 74 82Z'},
  diamante:{fy:50, sx:.92,  hat:[50,22,60,0],   d:roundPoly([[50,6],[94,50],[50,94],[6,50]],.2)},
  escudo:  {fy:45, sx:1,    hat:[50,16,86,-4],  d:'M15 16Q32 11 50 11Q68 11 85 16Q90 17.5 90 24L89 48C87 69 71 83 50 92C29 83 13 69 11 48L10 24Q10 17.5 15 16Z'},
  esbelta: {fy:58, sx:.85,  hat:[50,15,62,6,1.12], d:'M50 6C61 6 76 31 76 58C76 81 64 94 50 94C36 94 24 81 24 58C24 31 39 6 50 6Z'},
  bolso:   {fy:51, sx:1,    hat:[50,16,84,8],   d:'M32 10H68C82 10 90 18 90 32V68C90 82 82 90 68 90H32C18 90 10 82 10 68V32C10 18 18 10 32 10Z'},
  mascote: {fy:72, sx:.9,   hat:[50,36,100,7],  d:polar(50,66,cloudR([[-32,9,15],[-21,-12,17],[0,-21,21],[21,-12,17],[32,9,15]],[-32,32,-2,24]),240), amp:.45},
};
const SHAPES = Object.keys(SH).filter(k => k !== 'mascote');
(function(){ // contorno de recorte à mão
  const t = document.createElementNS(NS, 'svg'); t.style.cssText = 'position:absolute;width:0;height:0'; document.body.append(t);
  const p = document.createElementNS(NS, 'path'); t.append(p);
  Object.keys(SH).forEach((k, si) => {
    p.setAttribute('d', SH[k].d);
    const L = p.getTotalLength(), N = 160, pts = [];
    for (let i = 0; i < N; i++){ const q = p.getPointAtLength(i / N * L); pts.push([q.x, q.y]); }
    const cx = pts.reduce((s, q) => s + q[0], 0) / N, cy = pts.reduce((s, q) => s + q[1], 0) / N;
    const R = rng(11 + si * 7), ph = [R() * TAU, R() * TAU, R() * TAU], amp = SH[k].amp ?? .85;
    const w = pts.map(([x, y]) => { const a = Math.atan2(y - cy, x - cx), r = Math.hypot(x - cx, y - cy) || 1;
      const k2 = amp * (Math.sin(3 * a + ph[0]) * .5 + Math.sin(5 * a + ph[1]) * .32 + Math.sin(9 * a + ph[2]) * .18);
      return [x + (x - cx) / r * k2, y + (y - cy) / r * k2]; });
    let d = `M${f(w[0][0])} ${f(w[0][1])}`;
    for (let i = 0; i < N; i++){
      const a = w[(i - 1 + N) % N], b = w[i], c = w[(i + 1) % N], e = w[(i + 2) % N];
      d += `C${f(b[0] + (c[0] - a[0]) / 6)} ${f(b[1] + (c[1] - a[1]) / 6)} ${f(c[0] - (e[0] - b[0]) / 6)} ${f(c[1] - (e[1] - b[1]) / 6)} ${f(c[0])} ${f(c[1])}`;
    }
    SH[k].d = d + 'Z';
    p.setAttribute('d', SH[k].d); const bb = p.getBBox(); SH[k].bb = [bb.y, bb.y + bb.height];
  });
  t.remove();
})();
const COLORS = [
  {id:'azul', h:222, s:86, l:78}, {id:'agua', h:166, s:50, l:70}, {id:'violeta', h:258, s:80, l:81}, {id:'rosa', h:330, s:80, l:81},
  {id:'coral', h:8, s:86, l:78}, {id:'laranja', h:28, s:92, l:75}, {id:'amarelo', h:46, s:92, l:71}, {id:'lima', h:86, s:56, l:69},
];
const CI = Object.fromEntries(COLORS.map((c, i) => [c.id, i]));
const pal = c => typeof c === 'object' ? c : COLORS[CI[c] ?? c];
const bodyC = c => `hsl(${c.h} ${c.s}% ${c.l}%)`;
const depthC = c => `hsl(${c.h} ${Math.min(c.s + 6, 92)}% ${Math.max(40, Math.min(50, c.l - 31))}%)`;
const MASCOT = {h:255, s:30, l:96, mascot:true};
(function(){ // grão
  const S = 64, cv = document.createElement('canvas'); cv.width = cv.height = S;
  const g = cv.getContext('2d'), im = g.createImageData(S, S), R = rng(7);
  for (let i = 0; i < im.data.length; i += 4){ const v = R() - .5; im.data[i] = im.data[i + 1] = im.data[i + 2] = v > 0 ? 255 : 0; im.data[i + 3] = Math.abs(v) * 2 * 255; }
  g.putImageData(im, 0, 0);
  $('#defs').insertAdjacentHTML('beforeend', `<pattern id="grainP" patternUnits="userSpaceOnUse" width="30" height="30"><image href="${cv.toDataURL()}" width="30" height="30"/></pattern>`);
})();
let OV = false;
const pill = (x, y, w, h, r = 0) => OV
  ? `<ellipse cx="${f(x)}" cy="${f(y)}" rx="${f(w * .56)}" ry="${f(h / 2)}"${r ? ` transform="rotate(${r} ${x} ${y})"` : ''}/>`
  : `<rect x="${f(x - w / 2)}" y="${f(y - h / 2)}" width="${w}" height="${h}" rx="${Math.min(w, h) / 2}"${r ? ` transform="rotate(${r} ${x} ${y})"` : ''}/>`;
const oval = (x, y, rx, ry) => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}"/>`;
const sk = (d, w) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="${f(w)}" stroke-linecap="round" stroke-linejoin="round"/>`;
const up = (x, y, w, h, k) => sk(`M${x - w / 2} ${y + h / 2}Q${x} ${y - h * 1.5} ${x + w / 2} ${y + h / 2}`, 3.3 * k);
const down = (x, y, w, h, k) => sk(`M${x - w / 2} ${y - h / 2}Q${x} ${y + h * 1.5} ${x + w / 2} ${y - h / 2}`, 2.8 * k);
const EXPR = {
  neutro:    {f:(E,k)=>({l:pill(-E,0,7.4,14.8), r:pill(E,0,7.4,14.8), b:[`M${-E-4} -13.8Q${-E} -15.6 ${-E+3.6} -14`,`M${E-3.6} -14Q${E} -15.6 ${E+4} -13.8`]})},
  pensando:  {f:(E,k)=>({l:pill(-E+1.8,-2.4,7,12.6), r:pill(E+1.8,-3.4,7,12.6), b:[`M${-E-4.4} -11.4L${-E+3.6} -12.6`,`M${E-3.4} -16.4Q${E+.6} -20.4 ${E+4.6} -17.4`]})},
  curioso:   {f:(E,k)=>({l:pill(-E,.6,7,12.8,-7), r:pill(E,-.4,8.4,15.6,-7), b:[`M${-E-4} -12.4Q${-E} -13.6 ${-E+3.6} -12.2`,`M${E-3.8} -18Q${E} -21.8 ${E+4.2} -18.4`]})},
  focado:    {f:(E,k)=>({l:pill(-E,1.2,9.4,5.6), r:pill(E,1.2,9.4,5.6), b:[`M${-E-5} -7.4L${-E+4} -5.6`,`M${E-4} -5.6L${E+5} -7.4`]})},
  feliz:     {f:(E,k)=>({l:up(-E,.6,9.4,4,k), r:up(E,.6,9.4,4,k), b:[]})},
  surpreso:  {f:(E,k)=>({l:oval(-E,.4,4.8,6.8), r:oval(E,.4,4.8,6.8), b:[`M${-E-4.6} -15.6Q${-E} -19.8 ${-E+4.4} -16.4`,`M${E-4.4} -16.4Q${E} -19.8 ${E+4.6} -15.6`]})},
  preocupado:{f:(E,k)=>({l:pill(-E+.4,2.6,6.6,11), r:pill(E-.4,2.6,6.6,11), b:[`M${-E-4.4} -8.8L${-E+3.6} -12.8`,`M${E-3.6} -12.8L${E+4.4} -8.8`]})},
  sonolento: {f:(E,k)=>({l:sk(`M${-E-4.6} 3.4Q${-E} 5.4 ${-E+4.6} 3.4`,3*k), r:sk(`M${E-4.6} 3.4Q${E} 5.4 ${E+4.6} 3.4`,3*k), b:[`M${-E-4} -5.4L${-E+3.6} -4.6`,`M${E-3.6} -4.6L${E+4} -5.4`]})},
  calma:     {f:(E,k)=>({l:down(-E,0,9.4,3.4,k), r:down(E,0,9.4,3.4,k), b:[]})},
};
function faceInner(expr, size, sx, ov){
  const k = size <= 24 ? 1.25 : size <= 32 ? 1.12 : 1;
  OV = !!ov; const e = EXPR[expr].f(9.6 * sx, k); OV = false;
  const eye = s => `<g class="eye">${s}</g>`;
  const brows = size <= 24 ? '' : `<g class="brows" opacity=".82">${e.b.map(d => sk(d, size >= 96 ? 2.3 : size >= 48 ? 2.5 : 2.2)).join('')}</g>`;
  return `<g fill="currentColor">${eye(e.l)}${eye(e.r)}</g>${brows}`;
}
const faceScale = size => size <= 24 ? 1.45 : size <= 32 ? 1.36 : size <= 48 ? 1.24 : size <= 64 ? 1.16 : 1.06;

/* chapéu: desenho do protótipo B (cone curvo com ponta redonda, aba elíptica, faixa e brilho),
   convertido de Path2D para caminhos SVG. Unidades ×100, origem no centro da aba. */
const HATG = (() => { const cache = {};
  return (bw = .8, ch = .5) => {
    const key = bw + '|' + ch; if (cache[key]) return cache[key];
    const th = .11, yb = -th * .3, cb = .225, tipR = .03, bh = .085;
    const P0 = [0, yb], P1 = [-.03, yb - ch * .8], P2 = [.15, yb - ch];
    const Bz = t => [(1 - t) ** 2 * P0[0] + 2 * (1 - t) * t * P1[0] + t * t * P2[0], (1 - t) ** 2 * P0[1] + 2 * (1 - t) * t * P1[1] + t * t * P2[1]];
    const Dz = t => [2 * (1 - t) * (P1[0] - P0[0]) + 2 * t * (P2[0] - P1[0]), 2 * (1 - t) * (P1[1] - P0[1]) + 2 * t * (P2[1] - P1[1])];
    const L = [], R = [];
    for (let i = 0; i <= 30; i++){ const t = i / 30, [x, y] = Bz(t), [dx, dy] = Dz(t), l = Math.hypot(dx, dy), nx = -dy / l, ny = dx / l, w = cb * Math.pow(1 - t, 1.2) + tipR * t;
      L.push([x - nx * w, y - ny * w]); R.push([x + nx * w, y + ny * w]); }
    const S = v => f(v * 100), P = p => S(p[0]) + ' ' + S(p[1]);
    let cone = 'M' + P(L[0]); for (const p of L) cone += 'L' + P(p);
    cone += `A${S(tipR)} ${S(tipR)} 0 0 1 ${P(R[30])}`;
    for (let i = 29; i >= 0; i--) cone += 'L' + P(R[i]);
    cone += `Q0 ${S(yb + .07)} ${P(L[0])}Z`;
    const brim = `M${S(-bw / 2)} 0C${S(-bw * .25)} ${S(-th * .8)} ${S(bw * .25)} ${S(-th * .8)} ${S(bw / 2)} 0C${S(bw * .28)} ${S(th * .62)} ${S(-bw * .28)} ${S(th * .62)} ${S(-bw / 2)} 0Z`;
    const band = oy => `M-40 ${S(yb - bh / 2 + oy - .01)}Q0 ${S(yb + .07 - bh / 2 + oy)} 40 ${S(yb - bh / 2 + oy - .01)}`;
    const star4 = (x, y, r) => { const k = r * .18; return `M${f(x)} ${f(y - r)}Q${f(x + k)} ${f(y - k)} ${f(x + r)} ${f(y)}Q${f(x + k)} ${f(y + k)} ${f(x)} ${f(y + r)}Q${f(x - k)} ${f(y + k)} ${f(x - r)} ${f(y)}Q${f(x - k)} ${f(y - k)} ${f(x)} ${f(y - r)}Z`; };
    const sy = (yb - bh - .085) * 100, tip = Bz(.72);
    return cache[key] = { cone, brim, bandD: band(.004), band: band(-.006), bwD: (bh + .012) * 100, bwB: (bh - .006) * 100,
      spark: star4(0, sy, 7), sparkD: star4(.8, sy + 1, 7), sparkHi: star4(-1.2, sy - 1.4, 2.2), tipSpark: star4(tip[0] * 100 - 4, tip[1] * 100 + 5, 3.5) };
  };
})();
let uidN = 0;
function hatInner(size, opt = {}){
  const g = HATG(.8, .5 * (opt.tall || 1)), id = 'hc' + (++uidN), lg = size >= 96, tiny = size <= 24;
  const rim = lg ? '' : `;stroke:var(--hat-rim);stroke-width:${tiny ? 3.4 : 2.4};paint-order:stroke;stroke-linejoin:round`;
  let s = `<clipPath id="${id}"><path d="${g.cone}"/></clipPath>`;
  if (tiny) s += `<path d="${g.brim}" transform="translate(0 3)" style="fill:var(--hat-depth)${rim}"/>`;
  else for (const k of [1, 2, 3]) s += `<path d="${g.brim}" transform="translate(${f(.4 * k)} ${f(1.5 * k)})" style="fill:var(--hat-depth)${k === 3 ? rim : ''}"/>`;
  s += `<path d="${g.brim}" style="fill:var(--hat-cone)"/>`;
  if (!tiny) s += `<path d="${g.brim}" fill="url(#gHat)" opacity=".6"/><path d="M-34 -2.6C-20 -7 20 -7 34 -2.6" fill="none" stroke="#fff" stroke-opacity=".14" stroke-width="1.4" stroke-linecap="round"/>`;
  if (tiny) s += `<path d="${g.cone}" transform="translate(1.6 0)" style="fill:var(--hat-depth)"/>`;
  else for (const k of [1, 2, 3]) s += `<path d="${g.cone}" transform="translate(${k} ${f(.4 * k)})" style="fill:var(--hat-depth)${k === 3 ? rim : ''}"/>`;
  s += `<path d="${g.cone}" style="fill:var(--hat-cone)${tiny ? rim : ''}"/>`;
  s += `<g clip-path="url(#${id})"><path d="${g.bandD}" fill="none" style="stroke:var(--hat-band-depth)" stroke-width="${f(g.bwD + (tiny ? 3 : 0))}"/><path d="${g.band}" fill="none" style="stroke:var(--hat-band)" stroke-width="${f(g.bwB + (tiny ? 3 : 0))}"/>`;
  if (!tiny) s += `<rect x="-30" y="-62" width="62" height="66" fill="url(#gHat)"/>`;
  if (lg && !opt.nograin) s += `<rect x="-30" y="-62" width="62" height="66" fill="url(#grainP)" opacity=".12"/>`;
  s += `</g>`;
  if (!tiny){
    s += `<path d="${g.sparkD}" style="fill:var(--hat-spark-depth)"/><path d="${g.spark}" style="fill:var(--hat-spark)"/><path d="${g.sparkHi}" style="fill:var(--hat-spark-hi)" opacity=".9"/>`;
    if (size >= 64) s += `<path d="${g.tipSpark}" style="fill:var(--hat-spark)" opacity=".9"/>`;
  }
  return s;
}
// o: {shape, color, expr, size, hat, anim, tilt, id, label, deco, cls}
function avatar(o){
  const size = o.size || 56, shape = o.shape || 'bolso', sh = SH[shape], c = pal(o.color ?? 0), expr = o.expr || 'neutro';
  const lvl = size <= 24 ? 0 : size < 48 ? 1 : 2;
  const d = sh.d, body = c.mascot ? '#f4f2f8' : bodyC(c), depth = c.mascot ? '#a9a2c6' : depthC(c);
  const px = 100 / size, ex = lvl ? 3.2 : px * 1.05, ey = lvl ? 4.6 : px * 1.05, steps = lvl ? 4 : 1;
  let ext = '';
  for (let i = 1; i <= steps; i++) ext += `<path d="${d}" data-i="${i / steps}" transform="translate(${f(ex * i / steps)} ${f(ey * i / steps)})"/>`;
  const shade = lvl ? `<g clip-path="url(#cp-${shape})"><rect x="-10" y="-10" width="120" height="120" fill="#fff" opacity="${c.mascot ? .9 : .4}" mask="url(#hl-${shape})"/><rect x="-10" y="-10" width="120" height="120" fill="${depth}" opacity="${c.mascot ? .5 : .36}" mask="url(#sd-${shape})"/>${lvl === 2 ? `<rect x="0" y="0" width="100" height="100" fill="url(#grainP)" opacity="${c.mascot ? .1 : .14}"/>` : ''}</g>` : '';
  const clay = `<g class="ext" fill="${depth}">${ext}</g><path d="${d}" fill="${body}"/><path d="${d}" fill="url(#gBody)"/>${shade}`;
  const fs = faceScale(size) * (c.mascot ? 1.3 : 1);
  const face = `<g class="look"><g class="face" style="color:#111" transform="translate(50 ${sh.fy}) scale(${f(fs)})">${faceInner(expr, size, sh.sx, c.mascot)}</g></g>`;
  let bodyG = `<g class="bodyg">${clay}${face}</g>`;
  let hat = '';
  if (o.hat){
    const [ax, ay, w, r, tall] = sh.hat;
    let hx = ax, hy = ay, sc = w / 80 * (size < 96 && !c.mascot ? 1.12 : 1);
    if (size <= 24){
      sc = Math.min(1.05, w / 80 * 1.3);
      const bot = sh.bb[1] + 4, coneH = 40 * sc;
      const k = Math.min(.8, (96 - coneH) / (bot - ay));
      const tx = 50 - k * 50, ty = (100 + coneH - k * ay - k * bot) / 2;
      hx = tx + k * ax; hy = ty + k * ay;
      bodyG = `<g transform="translate(${f(tx)} ${f(ty)}) scale(${f(k)})">${bodyG.replace(`scale(${f(fs)})`, `scale(${f(fs * .92 / k)})`)}</g>`;
    }
    hat = `<g class="hatg"><g transform="translate(${f(hx)} ${f(hy)}) rotate(${r}) scale(${f(sc)})">${hatInner(size, {tall})}</g></g>`;
  }
  const anim = RM ? '' : o.anim === 'breathe' && size < 48 ? '' : (o.anim || '');
  const cls = ['av', anim, o.tilt ? 'tilt' : '', o.cls || ''].join(' ').trim();
  const a11y = o.deco ? 'aria-hidden="true"' : `role="img" aria-label="${esc(o.label || '')}"`;
  return `<span class="${cls}" style="width:${size}px;height:${size}px" data-shape="${shape}" data-size="${size}"${c.mascot ? ' data-m="1"' : ''}${o.id ? ` id="${o.id}"` : ''} ${a11y}><svg viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true" focusable="false">${bodyG}${hat}</svg></span>`;
}
(function(){ // máscaras e recortes por forma
  let s = '';
  for (const k of Object.keys(SH)){
    const d = SH[k].d;
    s += `<clipPath id="cp-${k}"><path d="${d}"/></clipPath>`;
    s += `<mask id="hl-${k}" maskUnits="userSpaceOnUse" x="-10" y="-10" width="120" height="120"><rect x="-10" y="-10" width="120" height="120" fill="#fff"/><path d="${d}" transform="translate(2.6 3.4)" fill="#000" filter="url(#soft)"/></mask>`;
    s += `<mask id="sd-${k}" maskUnits="userSpaceOnUse" x="-10" y="-10" width="120" height="120"><rect x="-10" y="-10" width="120" height="120" fill="#fff"/><path d="${d}" transform="translate(-3 -4.2)" fill="#000" filter="url(#soft)"/></mask>`;
  }
  $('#defs').insertAdjacentHTML('beforeend', s);
})();
export { avatar, SHAPES, COLORS, EXPR }
