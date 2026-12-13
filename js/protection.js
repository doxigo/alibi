import { coverFor, hasCoordinates, siteKey } from './sites.js'

export const report = (tabId, status) => chrome.storage.session.set({ [`protection-${tabId}`]: { ...status, updated: Date.now() } })
export const failed = (tabId, error, mode = 'Deep') => report(tabId, { state: 'failed', mode, detail: String(error.message ?? error).slice(0, 240) })

export async function tabStatus(tabId, settings, headersReady) {
  const key = `protection-${tabId}`
  const [saved, stored, tab, ip, headerError] = await Promise.all([
    chrome.storage.session.get(key), settings, chrome.tabs.get(tabId), chrome.storage.local.get('ipStatus'), headersReady,
  ])
  const site = siteKey(tab.url ?? '')
  const cover = coverFor(site ?? '', stored)
  const status = saved[key] ?? { state: 'configured', detail: 'Reload this tab to apply and check its cover.' }
  const warnings = []
  if (headerError) warnings.push(headerError)
  if (cover.configuration === 'ipAddress' && !hasCoordinates(cover)) {
    warnings.push('IP coordinates are missing. Sites with permission may see your device location.')
  }
  if (warnings.length) {
    if (['applied', 'off'].includes(status.state)) status.state = 'partial'
    status.detail = [...warnings, status.detail].join(' ')
  }
  return { ok: true, site, status, cover, ...ip }
}
