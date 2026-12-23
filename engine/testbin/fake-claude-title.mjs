// A claude that answers any one-off prompt (-p) with the title in FAKE_TITLE as the JSON the real CLI prints; the prompt it got goes to FAKE_TITLE_LOG.
import fs from 'node:fs'
let input = ''
process.stdin.setEncoding('utf8').on('data', (s) => (input += s)).on('end', () => {
  if (process.env.FAKE_TITLE_LOG) fs.writeFileSync(process.env.FAKE_TITLE_LOG, JSON.stringify({ argv: process.argv.slice(2), input }))
  console.log(JSON.stringify({ type: 'result', result: process.env.FAKE_TITLE ?? '' }))
})
