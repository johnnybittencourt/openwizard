// `npm run desktop`: starts Electron with a clean environment. VS Code exports ELECTRON_RUN_AS_NODE=1 to its terminals,
// which would make Electron run as plain Node.
const { spawn } = require('node:child_process')
const path = require('node:path')

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 0))
