import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { initPrefs } from './prefs.js'
import { adoptOnOpen, initSettings } from './settingsStore.js'
import { restoreSizes } from './side.js'
import './theme.css'
import './shell.css'
import './sidebar.css'
import './panel.css'
import './timeline.css'
import './cards.css'
import './composer.css'
import './settings.css'

initPrefs() // lang, theme and motion land on <html> before the first render
initSettings() // device settings that change the look (fonts, chat width) too
if (window.desktop?.platform) document.documentElement.dataset.platform = window.desktop.platform
restoreSizes([
  '--side-w', '--panel-w', '--panel-diff-w', '--flow-insp-w',
  '--panel-w-task', '--panel-w-files', '--panel-w-notes', '--panel-w-changes', '--panel-w-browser', '--panel-w-terminal', '--panel-w-pr', '--panel-w-tree',
]) // widths the person dragged

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
void adoptOnOpen()
