import { resolveLanguage, setLanguage } from '../../shared/i18n'

async function start(): Promise<void> {
  const language = await window.electron.ipcRenderer.invoke('getAppLanguage').catch(() => undefined)
  const resolved = resolveLanguage(language, navigator.languages)
  setLanguage(resolved)
  document.documentElement.lang = resolved
  window.electron.ipcRenderer.on('appLanguageChanged', (_event, nextLanguage) => {
    if (nextLanguage !== resolved) window.location.reload()
  })

  switch (window.location.pathname.split('/').pop()) {
    case 'floating.html':
      await import('./floating')
      break
    case 'traymenu.html':
      await import('./traymenu')
      break
    default:
      await import('./main')
  }
}

void start()
