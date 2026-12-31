// The engine as the tours start it: engine/main.ts with some of its waits (MS, engine/model.ts) read from <home>/waits.json each
// time they are used, so a step can shorten one while it runs. The real numbers are proven by the unit tests, on a manual clock.
import fs from 'node:fs'
import path from 'node:path'
import { MS } from '../../dist/engine/model.js'

const file = path.join(process.env.OPENWIZARD_HOME, 'waits.json')
for (const [k, real] of Object.entries(MS))
  Object.defineProperty(MS, k, { enumerable: true, get: () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))[k] ?? real
    } catch {
      return real // no file: the app's own number
    }
  } })
await import('../../dist/engine/main.js')
