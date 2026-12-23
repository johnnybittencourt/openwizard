// Every license that travels with the app, as one text: ours, the notices in legal/, then each production package's own.
// vite.config.ts writes it to dist/ui/licenses.txt, so the list is always that of the build it ships in.
import fs from 'node:fs'
import path from 'node:path'

const ALLOWED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Apache-2.0', 'OFL-1.1', 'Zlib', 'BlueOak-1.0.0', 'Python-2.0', 'CC0-1.0', 'Unlicense'])
/** An SPDX expression we may ship: one side of an OR is enough, every part of an AND is needed. */
export const allowed = (spdx) => (spdx ?? '').replace(/[()]/g, '').split(' OR ').some((side) => side.split(' AND ').every((id) => ALLOWED.has(id)))

const LICENSE_FILE = /^(licen[cs]e|copying|notice|third.?party)/i
const filesIn = (dir) => fs.readdirSync(dir).filter((f) => LICENSE_FILE.test(f)).sort().map((f) => path.join(dir, f))
  .flatMap((f) => (fs.statSync(f).isDirectory() ? fs.readdirSync(f).sort().map((x) => path.join(f, x)) : [f]))

const AS_IS = 'THE SOFTWARE IS PROVIDED "AS IS"'
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

${AS_IS}, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`
const ISC = `Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

${AS_IS} AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`
/** Packages published without a license file: the notice of their repository. */
const UNPACKED = {
  isarray: `Copyright (c) 2013 Julian Gruber\n\n${MIT}`,
  'lazy-val': `Copyright (c) Vladimir Krivosheev\n\n${MIT}`,
  saxes: `Copyright (c) Contributors\nForked from sax: Copyright (c) Isaac Z. Schlueter and Contributors\n\n${ISC}`,
}

export function licensesText(root) {
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n').trim()
  const texts = new Map() // license text -> the packages that carry it
  for (const [key, pkg] of Object.entries(JSON.parse(read('package-lock.json')).packages)) {
    if (!key || pkg.dev || pkg.devOptional || (pkg.optional && !fs.existsSync(path.join(root, key)))) continue
    const name = key.replace(/^.*node_modules\//, '')
    if (!allowed(pkg.license)) throw new Error(`${name}: license ${pkg.license} may not ship (legal/README.md)`)
    const found = filesIn(path.join(root, key)).map((f) => read(path.relative(root, f)))
    if (!found.length && !UNPACKED[name]) throw new Error(`${name} has no license file: add its notice to scripts/licenses.mjs`)
    for (const text of found.length ? found : [UNPACKED[name]]) texts.set(text, [...(texts.get(text) ?? []), `${name} ${pkg.version} (${pkg.license})`])
  }
  const rule = '='.repeat(80)
  return [read('LICENSE'), read('legal/THIRD_PARTY_NOTICES.md'), ...[...texts].map(([text, who]) => `${who.join('\n')}\n\n${text}`)].join(`\n\n${rule}\n\n`) + '\n'
}
