import locations from './locationsConfigurations.js'
import { languagesFor, SEALED_POLICY, staleIp } from './sites.js'
import { importPlan, recoverDeep, checkedSettingsCover, checkedSite, exportSettings, lookupIp, saveSettings, SETTINGS_KEYS } from './settings.js'
import diagnose from './diagnostics.js'

const $ = (selector) => document.querySelector(selector)
let stored = await chrome.storage.local.get([...SETTINGS_KEYS, 'importUndo'])
let selected = null
let configuration = 'custom'
let ipChecked
let expiry = null
let dirty = false
let revision = 0
let checking = false
let diagnosticRevision = 0
const invalidateDiagnostics = () => {
  diagnosticRevision++
  $('#results').hidden = true
}
const notice = (text, error = false) => {
  $('#notice').textContent = text
  $('#notice').dataset.error = String(error)
  $('#notice').hidden = false
  if (error) $('#notice').focus()
}
const run = (job) => async (event) => {
  event?.preventDefault()
  try { await job(event) } catch (error) { notice(error.message, true) }
}
const save = async (action) => {
  stored = await saveSettings(action)
  renderLists()
  refreshStatus()
}
const fields = () => {
  const number = (id) => $(id).value.trim() === '' ? null : Number($(id).value.trim().replace(',', '.'))
  const cover = { configuration, timezone: $('#timezone').value.trim() || null, locale: $('#locale').value.trim() || null,
    lat: number('#lat'), lon: number('#lon'), useDebuggerApi: $('#mode').value === 'deep', sealWebRtc: $('#seal').checked }
  if (selected) cover.expiresAt = $('#expiry').value === 'keep' ? expiry : Number($('#expiry').value) ? Date.now() + Number($('#expiry').value) * 60000 : null
  return { ...checkedSettingsCover(cover, !!selected), ...(selected ? { expiresAt: cover.expiresAt } : {}) }
}
const showPreset = () => {
  const preset = $('#preset')
  preset.value = configuration
  if (preset.selectedIndex < 0) preset.value = ''
}
const showCover = (cover, checked) => {
  revision++
  ipChecked = checked
  configuration = cover.configuration ?? 'custom'
  showPreset()
  for (const key of ['timezone', 'locale', 'lat', 'lon']) $(`#${key}`).value = cover[key] ?? ''
  $('#mode').value = cover.useDebuggerApi ? 'deep' : 'stealth'
  $('#seal').checked = !!cover.sealWebRtc
}
const rtcPolicy = chrome.privacy.network.webRTCIPHandlingPolicy
const showWebRtcPolicy = async () => {
  const setting = await rtcPolicy.get({ incognito: chrome.extension.inIncognitoContext }).catch(() => ({}))
  const note = $('#rtcPolicy')
  if (!setting.value) note.textContent = 'Browser WebRTC protection could not be verified.'
  else if (setting.value === SEALED_POLICY) note.textContent = 'Browser WebRTC seal is active for all sites.'
  else if (stored.sealWebRtc) note.textContent = 'The requested browser WebRTC seal is not active.'
  else note.textContent = ''
  note.hidden = !note.textContent
}
rtcPolicy.onChange.addListener(showWebRtcPolicy)
const selectRule = (site) => {
  selected = site
  dirty = false
  $('#editorTitle').textContent = site ?? 'All sites'
  $('#scopeNote').textContent = site ? 'Applies to this site and its subdomains. More specific rules win.' : 'Used wherever no site rule applies.'
  showWebRtcPolicy()
  $('#expiry').disabled = !site
  $('#removeRule').hidden = !site
  expiry = site ? stored.sites[site].expiresAt ?? null : null
  $('#expiry').value = 'keep'
  showCover(site ? { useDebuggerApi: stored.useDebuggerApi, ...stored.sites[site] } : exportSettings(stored).cover)
  renderLists()
}
const renderLists = () => {
  const query = $('#search').value.toLowerCase()
  const focused = $('#rules').contains(document.activeElement) ? document.activeElement.dataset.site : null
  $('#rules').replaceChildren()
  for (const site of [null, ...Object.keys(stored.sites ?? {}).sort()]) {
    if (site && !site.toLowerCase().includes(query)) continue
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.site = site ?? ''
    const expires = site && stored.sites[site].expiresAt
    button.textContent = (site ?? 'All sites') + (expires ? ` (until ${new Date(expires).toLocaleString()})` : '')
    button.setAttribute('aria-current', String(site === selected))
    button.addEventListener('click', () => {
      if (dirty) return notice('Save your changes before selecting another cover, or reload this manager to discard them.', true)
      selectRule(site)
    })
    $('#rules').append(button)
    if (focused === button.dataset.site) button.focus({ preventScroll: true })
  }
  const chosen = $('#profiles').value
  $('#profiles').replaceChildren(new Option('Choose a profile', ''))
  for (const name of Object.keys(stored.profiles ?? {}).sort()) $('#profiles').add(new Option(name, name))
  $('#profiles').value = chosen
  $('#loadProfile').disabled = $('#removeProfile').disabled = !$('#profiles').value
}
for (const [key, place] of Object.entries(locations)) $('#preset').add(new Option(place.name, key))
$('#search').addEventListener('input', renderLists)
$('#profiles').addEventListener('change', renderLists)
$('#editor').addEventListener('input', (event) => {
  revision++
  dirty = true
  if (['timezone', 'locale', 'lat', 'lon'].includes(event.target.id)) {
    configuration = 'custom'
    showPreset()
  }
})
$('#preset').addEventListener('change', run(async () => {
  const choice = $('#preset').value
  if (!choice) {
    configuration = 'custom'
    dirty = true
    return
  }
  const site = selected, requestedRevision = revision
  $('#preset').disabled = true
  try {
    const { cover, checked } = choice === 'ipAddress' ? await lookupIp() : { cover: locations[choice] ?? {} }
    if (selected !== site || requestedRevision !== revision) return
    showCover({ ...cover, configuration: choice, useDebuggerApi: $('#mode').value === 'deep', sealWebRtc: $('#seal').checked }, checked)
    dirty = true
  } finally {
    showPreset()
    $('#preset').disabled = false
  }
}))
$('#editor').addEventListener('submit', run(async () => {
  if ($('#preset').disabled) throw new Error('Wait for the IP lookup to finish before saving.')
  const cover = fields()
  const site = selected, savedRevision = revision
  await save({ command: 'cover', site, changes: cover, ipChecked })
  if (selected === site && revision === savedRevision) selectRule(site)
  notice('Cover saved. Open tabs show whether a reload is needed.')
}))
$('#addRule').addEventListener('submit', run(async () => {
  if (dirty) throw new Error('Save your current edits before adding a site.')
  const site = checkedSite($('#newSite').value)
  if (!Object.hasOwn(stored.sites ?? {}, site)) await save({ command: 'cover', site, changes: exportSettings(stored).cover })
  selectRule(site)
  $('#newSite').value = ''
  $('#timezone').focus()
}))
$('#removeRule').addEventListener('click', run(async () => {
  await save({ command: 'removeSite', site: selected })
  selectRule(null)
  notice('Site rule removed. It now uses the next matching rule or All sites.')
}))
$('#saveProfile').addEventListener('submit', run(async () => {
  const { expiresAt, ...cover } = fields()
  const name = $('#profileName').value.trim()
  await save({ command: 'profile', name, cover })
  $('#profiles').value = name
  renderLists()
  notice('Profile saved.')
}))
$('#loadProfile').addEventListener('click', () => {
  const profile = stored.profiles?.[$('#profiles').value]
  if (!profile) return
  showCover(profile)
  dirty = true
  notice('Profile loaded into the form. Save cover to apply it.')
})
$('#removeProfile').addEventListener('click', run(async () => {
  await save({ command: 'removeProfile', name: $('#profiles').value })
  notice('Profile deleted. Existing site covers are unchanged.')
}))
$('#export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(exportSettings(stored), null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'alibi-settings.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
})
let pendingImport = null
const closePreview = () => {
  pendingImport = null
  $('#importPreview').hidden = true
  $('#importChanges').replaceChildren()
}
$('#undoImport').hidden = !stored.importUndo
$('#cancelImport').addEventListener('click', () => { closePreview(); $('#import').focus() })
$('#import').addEventListener('click', () => $('#importFile').click())
$('#importFile').addEventListener('change', run(async () => {
  const file = $('#importFile').files[0]
  $('#importFile').value = ''
  if (!file) return
  if (dirty) throw new Error('Save your edits before importing a backup.')
  if (file.size > 1024 * 1024) throw new Error('Backups must be smaller than 1 MB.')
  const data = JSON.parse(await file.text())
  const preview = importPlan(stored, data)
  closePreview()
  if (!preview.length) return notice('The backup matches your settings.')
  pendingImport = { data, preview }
  for (const entry of preview) {
    const line = document.createElement('li')
    const label = entry.kind === 'cover' ? 'All sites' : `${entry.kind === 'sites' ? 'Site' : 'Profile'} ${entry.name}`
    line.textContent = `${entry.before ? 'Replace' : 'Add'} ${label}`
    $('#importChanges').append(line)
  }
  $('#importPreview').hidden = false
  $('#confirmImport').focus()
}))
$('#confirmImport').addEventListener('click', run(async () => {
  if (!pendingImport || dirty) throw new Error('Save any edits and preview the import again.')
  await save({ command: 'import', ...pendingImport })
  closePreview()
  selectRule(null)
  $('#undoImport').hidden = false
  $('#undoImport').focus()
  notice('Backup imported.')
}))
$('#undoImport').addEventListener('click', run(async () => {
  if (dirty) throw new Error('Save your edits before undoing the import.')
  await save({ command: 'undoImport' })
  closePreview()
  selectRule(null)
  $('#undoImport').hidden = true
  $('#import').focus()
  notice('Import undone. Any later edits were kept.')
}))

const refreshStatus = async () => {
  const tabId = Number($('#tabs').value)
  $('#checkTab').disabled = !tabId || checking
  $('#reloadTab').disabled = !tabId
  $('#recoverDeep').hidden = true
  if (!tabId) { $('#ipStatus').textContent = ''; return }
  const answer = await chrome.runtime.sendMessage({ status: tabId })
  if (Number($('#tabs').value) !== tabId) return answer
  if (!answer?.ok) return $('#appliedStatus').textContent = answer?.error ?? 'Status unavailable.'
  $('#appliedStatus').textContent = `${answer.status.state.replaceAll('-', ' ')}: ${answer.status.detail ?? ''}`
  $('#recoverDeep').hidden = !(answer.cover?.useDebuggerApi && answer.status.mode === 'Deep' && answer.status.state === 'failed' && answer.site)
  $('#recoverDeep').dataset.site = answer.site ?? ''
  const ip = answer.ipStatus
  const last = ip?.lastSuccess ? `Last verified ${new Date(ip.lastSuccess).toLocaleString()}.` : 'No successful lookup yet.'
  const failed = ip?.error ? ` ${ip.source} check failed. ${ip.error}` : ''
  const stale = answer.cover?.configuration === 'ipAddress' && staleIp(ip) ? 'IP location is stale. ' : ''
  $('#ipStatus').textContent = stale + last + failed
  return answer
}
$('#recoverDeep').addEventListener('click', run(() => recoverDeep(Number($('#tabs').value), $('#recoverDeep').dataset.site)))
const initial = new URL(location.href).searchParams.get('tab')
const refreshTabs = async () => {
  const chosen = $('#tabs').value || initial
  const tabs = (await chrome.tabs.query({})).filter((tab) => /^https?:/.test(tab.url ?? ''))
  $('#tabs').replaceChildren(...tabs.map((tab) => new Option(`${new URL(tab.url).hostname} (tab ${tab.id})`, String(tab.id))))
  if (tabs.some((tab) => String(tab.id) === chosen)) $('#tabs').value = chosen
  if (!tabs.length) {
    $('#tabs').add(new Option('No website tabs open', ''))
    $('#appliedStatus').textContent = 'Open a website to check its cover.'
  }
  refreshStatus()
}
chrome.tabs.onCreated.addListener(refreshTabs)
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === Number($('#tabs').value)) invalidateDiagnostics()
  refreshTabs()
})
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId === Number($('#tabs').value) && (change.url || change.status === 'loading')) invalidateDiagnostics()
  if (change.url || change.status === 'complete') refreshTabs()
})
await refreshTabs()
$('#tabs').addEventListener('change', () => { invalidateDiagnostics(); refreshStatus() })
$('#reloadTab').addEventListener('click', run(async () => { await chrome.tabs.reload(Number($('#tabs').value)); notice('Tab reloading.') }))
$('#checkTab').addEventListener('click', run(async () => {
  invalidateDiagnostics()
  const revision = diagnosticRevision
  const tabId = Number($('#tabs').value)
  checking = true
  $('#checkTab').disabled = true
  $('#checkTab').textContent = 'Checking...'
  let timer
  try {
    const [answer, target] = await Promise.all([refreshStatus(), chrome.webNavigation.getFrame({ tabId, frameId: 0 })])
    if (!answer?.ok) throw new Error(answer?.error ?? 'Status unavailable.')
    if (!target?.documentId || revision !== diagnosticRevision || Number($('#tabs').value) !== tabId) {
      throw new Error('The tab changed. Run diagnostics again.')
    }
    const origin = new URL(target.url).origin
    if (!window.confirm(`Run diagnostics for ${origin}?\n\nThe header check can send this site origin to httpbingo.org. Both httpbingo.org and Google's STUN server can see your IP address.`)) return
    const expected = answer.cover
    const [{ result, documentId }] = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId, documentIds: [target.documentId] }, world: 'MAIN', func: diagnose }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The page did not finish its checks. Reload it and try again.')), 8000) }),
    ])
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 })
    if (revision !== diagnosticRevision || Number($('#tabs').value) !== tabId || frame?.documentId !== documentId) {
      notice('The tab or its cover changed. Run diagnostics again.')
      return
    }
    if (!result) throw new Error('This page did not return diagnostic results.')
    const tbody = $('#results tbody')
    $('#results caption').textContent = `${new URL(frame.url).hostname}, checked ${new Date().toLocaleString()}. A match does not prove anonymity.`
    tbody.replaceChildren()
    const row = (label, want, actual) => {
      const tr = document.createElement('tr')
      for (const text of [label, want, actual]) { const td = document.createElement('td'); td.textContent = text; tr.append(td) }
      tbody.append(tr)
    }
    for (const name of ['page', 'frame', 'classic', 'module']) {
      const observed = result[name]
      const temporal = observed?.temporalZone && observed.temporalZone !== observed.timezone ? ` (Temporal reports ${observed.temporalZone})` : ''
      row(`${name}: time zone / locale / language`, `${expected.timezone ?? 'Browser default'} / ${expected.locale ?? 'Browser default'}`, observed?.error ?? `${observed?.timezone}${temporal} / ${observed?.locale} / ${observed?.language}`)
    }
    row('Accept-Language header', expected.locale ? languagesFor(expected.locale).join(', ') : 'Browser default', result.headers.error ?? result.headers.language)
    row('Geolocation', expected.lat == null ? 'Browser default' : `${expected.lat}, ${expected.lon}`, result.geolocation.error ?? `${result.geolocation.latitude}, ${result.geolocation.longitude}`)
    row('WebRTC candidates', 'Inspect for unexpected addresses', result.webrtc.error ?? (result.webrtc.addresses.join(', ') || 'No candidates; inconclusive'))
    $('#results').hidden = false
    notice('Diagnostics finished. Blocked and timed-out checks remain unverified.')
  } finally { clearTimeout(timer); checking = false; $('#checkTab').disabled = !Number($('#tabs').value); $('#checkTab').textContent = 'Run diagnostics' }
}))
chrome.storage.onChanged.addListener((changes, area) => {
  const coverChanged = area === 'local' && SETTINGS_KEYS.some((key) => key !== 'profiles' && Object.hasOwn(changes, key))
  if (coverChanged) invalidateDiagnostics()
  if (area === 'session') {
    if (!changes.headerError && !Object.hasOwn(changes, `protection-${$('#tabs').value}`)) return
    invalidateDiagnostics()
  }
  if (area === 'local') {
    if (changes.sealWebRtc) queueMicrotask(showWebRtcPolicy)
    if (changes.importUndo) $('#undoImport').hidden = !changes.importUndo.newValue
    for (const [key, value] of Object.entries(changes)) {
      if (value.newValue === undefined) delete stored[key]
      else stored[key] = value.newValue
    }
    if (!dirty && coverChanged) {
      selectRule(selected && Object.hasOwn(stored.sites ?? {}, selected) ? selected : null)
    } else if (changes.sites || changes.profiles) renderLists()
  }
  refreshStatus()
})
selectRule(null)
refreshStatus()
