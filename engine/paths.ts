import os from 'node:os'
import path from 'node:path'
import { BRAND } from '../shared/brand.js'

/** Where the engine keeps its data: OPENWIZARD_HOME, else the per-OS app data dir + BRAND.dataDir. */
export function dataDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  const override = env[`${BRAND.envPrefix}_HOME`]
  if (override) return path.resolve(override)
  const p = platform === 'win32' ? path.win32 : path.posix
  const base =
    platform === 'win32' ? env.LOCALAPPDATA || p.join(home, 'AppData', 'Local')
    : platform === 'darwin' ? p.join(home, 'Library', 'Application Support')
    : env.XDG_DATA_HOME?.startsWith('/') ? env.XDG_DATA_HOME // the XDG spec ignores relative values
    : p.join(home, '.local', 'share')
  return p.join(base, BRAND.dataDir)
}

export default (): string => dataDir(process.env, process.platform, os.homedir())
