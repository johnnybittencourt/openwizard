import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { dataDir } from './paths.js'

test('dataDir per OS and override', () => {
  assert.equal(dataDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\openwizard-next')
  assert.equal(dataDir({}, 'win32', 'C:\\Users\\a'), 'C:\\Users\\a\\AppData\\Local\\openwizard-next')
  assert.equal(dataDir({}, 'darwin', '/Users/a'), '/Users/a/Library/Application Support/openwizard-next')
  assert.equal(dataDir({ XDG_DATA_HOME: '/x/data' }, 'linux', '/home/a'), '/x/data/openwizard-next')
  assert.equal(dataDir({ XDG_DATA_HOME: 'relative' }, 'linux', '/home/a'), '/home/a/.local/share/openwizard-next')
  assert.equal(dataDir({}, 'linux', '/home/a'), '/home/a/.local/share/openwizard-next')
  assert.equal(dataDir({ OPENWIZARD_HOME: 'some/dir' }, 'linux', '/home/a'), path.resolve('some/dir'))
})
