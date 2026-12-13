import { startCompanion } from './companion.js'
import { watchNavigation } from './navigation.js'
import { startPolicies } from './policies.js'
import { tabStatus } from './protection.js'
import { ipCover, siteKey } from './sites.js'
import { SETTINGS_KEYS, settingsWriter } from './settings.js'

const KEYS = SETTINGS_KEYS.filter((key) => key !== 'profiles')
const writeSettings = settingsWriter(chrome.storage.local)
// Kept as a promise so a warm worker answers instantly and a cold one still waits for storage.
let settings = chrome.storage.local.get(KEYS)
const getSettings = () => settings
const policies = startPolicies(getSettings)
const reconcileTabs = watchNavigation(getSettings, policies)
const companion = startCompanion(writeSettings)

const scheduleExpiry = async () => {
  const { sites = {} } = await settings
  const deadlines = Object.values(sites).map((rule) => rule.expiresAt).filter(Number.isFinite)
  await chrome.alarms.clear('expireCovers')
  if (deadlines.length) await chrome.alarms.create('expireCovers', { when: Math.max(Date.now() + 100, Math.min(...deadlines)) })
}
writeSettings({ command: 'expire' }).then(scheduleExpiry).catch(console.error)
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === 'expireCovers') return writeSettings({ command: 'expire' }).then(scheduleExpiry).catch(console.error)
})

const changedKeys = (before, after) => new Set(KEYS.filter((key) => key === 'sites'
  ? JSON.stringify(before.sites) !== JSON.stringify(after.sites)
  : before[key] !== after[key]))

let updating = Promise.all([policies.userScriptReady, policies.headersReady])
const refreshSettings = () => {
  const before = settings
  const next = chrome.storage.local.get(KEYS)
  settings = next
  updating = updating.catch(() => {}).then(async () => {
    const [old, current] = await Promise.all([before, next])
    const changed = changedKeys(old, current)
    if (!changed.size) return
    const refreshHeaders = changed.has('locale') || changed.has('sites') || await policies.headersReady
    const changes = [policies.syncUserScript(), reconcileTabs(old, current)]
    if (refreshHeaders) changes.push(policies.syncHeaders())
    if (changed.has('sealWebRtc')) changes.push(policies.syncWebRtc())
    companion.syncIpAlarm().catch(console.error)
    if (changed.has('sites')) scheduleExpiry().catch(console.error)
    if (changed.has('configuration') || changed.has('timezone')) companion.checkCompanion().catch(console.error)
    const results = await Promise.allSettled(changes)
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  })
  updating.catch(console.error)
  return updating
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some((key) => KEYS.includes(key))) refreshSettings()
})

// A popup can request a reload before storage.onChanged has been delivered.
const save = async (action) => {
  const stored = await writeSettings(action)
  if (!['profile', 'removeProfile'].includes(action.command)) {
    if (changedKeys(await settings, stored).size) await refreshSettings()
    else await updating
  }
  return stored
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL('html/'))) return
  if (message?.lookupIp) {
    const checked = Date.now()
    ipCover().then((cover) => respond({ ok: true, cover, checked }), (error) => respond({ ok: false, error: error.message }))
    return true
  }
  if (message?.settings) {
    if (!['cover', 'removeSite', 'profile', 'removeProfile', 'import', 'undoImport'].includes(message.settings.command)) {
      respond({ ok: false, error: 'Unknown settings request.' })
      return
    }
    save(message.settings).then((stored) => respond({ ok: true, stored }), (error) => respond({ ok: false, error: error.message }))
    return true
  }
  if (Number.isInteger(message?.recoverDeep)) {
    const tabId = message.recoverDeep
    const recover = async () => {
      const tab = await chrome.tabs.get(tabId)
      const site = siteKey(tab.url ?? '')
      const key = `protection-${tabId}`
      const status = (await chrome.storage.session.get(key))[key]
      if (!site || site !== message.site || status?.state !== 'failed' || status.mode !== 'Deep') throw new Error('The tab or its status changed. Check it again.')
      await save({ command: 'recoverSite', site })
      if (siteKey((await chrome.tabs.get(tabId)).url ?? '') === site) await chrome.tabs.reload(tabId)
    }
    recover().then(() => respond({ ok: true }), (error) => respond({ ok: false, error: error.message }))
    return true
  }
  if (Number.isInteger(message?.status)) {
    const tabId = message.status
    tabStatus(tabId, settings, policies.headersReady).then(respond, (error) => respond({ ok: false, error: error.message }))
    return true
  }
  if (message?.checkCompanion) companion.checkCompanion().catch(console.error)
})

chrome.runtime.onInstalled.addListener((details) => {
  companion.probeCompanion()
  if (details.reason === 'install') {
    chrome.tabs.create({
      active: true,
      url: 'html/info.html',
    })
  }
})
