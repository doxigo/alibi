import { coordinates, coverFor, followIp, hasCoordinates, isActive, siteKey } from './sites.js'

export const COVER_FIELDS = ['configuration', 'timezone', 'locale', 'lat', 'lon', 'useDebuggerApi', 'sealWebRtc', 'expiresAt']
export const SETTINGS_KEYS = [...COVER_FIELDS.filter((key) => key !== 'expiresAt'), 'sites', 'profiles']
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const limited = (value, max, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${label}.`)
  return value.trim()
}

export const checkedSite = (value) => {
  const input = limited(value, 2048, 'site')
  const site = siteKey(input.includes('://') ? input : `https://${input}`)
  if (!site || site.length > 253 || /[\s*]/.test(site)) throw new Error('Enter a website hostname or an HTTP(S) URL.')
  return site
}

export const checkedSettingsCover = (value, temporary = false) => {
  if (!object(value)) throw new Error('Invalid cover.')
  for (const key of Object.keys(value)) if (!COVER_FIELDS.includes(key)) throw new Error(`Unknown cover field: ${key}`)
  const configuration = limited(value.configuration ?? 'custom', 80, 'configuration')
  let timezone = value.timezone ?? null
  let locale = value.locale ?? null
  if (timezone !== null) {
    timezone = limited(timezone, 128, 'time zone')
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
  }
  if (locale !== null) locale = new Intl.Locale(limited(locale, 128, 'locale')).toString()
  const cover = { configuration, timezone, locale, ...coordinates(value.lat, value.lon) }
  for (const key of ['useDebuggerApi', 'sealWebRtc']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error(`Invalid ${key}.`)
    if (value[key] !== undefined) cover[key] = value[key]
  }
  if (configuration === 'browserDefault') Object.assign(cover, { timezone: null, locale: null, lat: null, lon: null })
  if (value.expiresAt != null) {
    if (!temporary || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) throw new Error('Invalid expiry time.')
    cover.expiresAt = value.expiresAt
  }
  return cover
}

export const exportSettings = (stored) => ({
  version: 1,
  cover: checkedSettingsCover({ configuration: isActive(stored) ? 'custom' : 'browserDefault',
    ...Object.fromEntries(COVER_FIELDS.filter((key) => key !== 'expiresAt' && stored[key] !== undefined).map((key) => [key, stored[key]])) }),
  sites: stored.sites ?? {}, profiles: stored.profiles ?? {},
})

const savedCover = (value, temporary = false, previous) => {
  const cover = checkedSettingsCover(value, temporary)
  if (cover.configuration !== 'ipAddress' || (cover.timezone && cover.locale && hasCoordinates(cover))) return cover
  // Older versions saved partial IP results. Let the user change mode or WebRTC while waiting for a refresh.
  if (previous && ['configuration', 'timezone', 'locale', 'lat', 'lon'].every((key) => (previous[key] ?? null) === cover[key])) return cover
  throw new Error('IP location is incomplete. Choose Match my IP address again.')
}

export const checkedImport = (value) => {
  if (!object(value) || value.version !== 1 || Object.keys(value).some((key) => !['version', 'cover', 'sites', 'profiles'].includes(key))) throw new Error('Unsupported Alibi backup. Expected version 1.')
  const result = { ...savedCover(value.cover), sites: {}, profiles: {} }
  for (const kind of ['sites', 'profiles']) {
    const entries = value[kind] ?? {}
    if (!object(entries) || Object.keys(entries).length > (kind === 'sites' ? 1000 : 100)) throw new Error(`Too many or invalid ${kind}.`)
    result[kind] = Object.fromEntries(Object.entries(entries).map(([name, cover]) => [
      kind === 'sites' ? checkedSite(name) : limited(name, 80, 'profile name'), savedCover(cover, kind === 'sites'),
    ]))
  }
  return result
}

const recordKey = (record) => JSON.stringify(record, COVER_FIELDS)
const globalRecord = (stored) => ({ useDebuggerApi: false, sealWebRtc: false, ...exportSettings(stored).cover })
const namedRecord = (records, name) => Object.hasOwn(records ?? {}, name) ? records[name] : null

export const importPlan = (stored, data) => {
  const imported = checkedImport(data)
  const entries = []
  const compare = (kind, name, before, after) => {
    if (recordKey(before) !== recordKey(after)) entries.push({ kind, name, before, after })
  }
  compare('cover', '', globalRecord(stored), globalRecord(imported))
  for (const kind of ['sites', 'profiles']) {
    const names = Object.keys(imported[kind]).sort()
    const count = new Set([...Object.keys(stored[kind] ?? {}), ...names]).size
    if (count > (kind === 'sites' ? 1000 : 100)) throw new Error('The merged backup exceeds the rule or profile limit.')
    for (const name of names) compare(kind, name, namedRecord(stored[kind], name), imported[kind][name])
  }
  return entries
}

const applyImport = (stored, entries, undo) => {
  const changes = { importUndo: undo ? null : entries }
  for (const { kind, name, before, after } of entries) {
    const current = kind === 'cover' ? globalRecord(stored) : namedRecord(stored[kind], name)
    if (undo && recordKey(current) !== recordKey(after)) continue
    const value = undo ? before : after
    if (kind === 'cover') Object.assign(changes, value)
    else {
      changes[kind] ??= Object.assign(Object.create(null), stored[kind])
      if (value === null) delete changes[kind][name]
      else changes[kind][name] = value
    }
  }
  return changes
}

export const settingsChange = (stored, action, now = Date.now()) => {
  if (!object(action)) throw new Error('Invalid settings request.')
  const sites = { ...stored.sites }
  switch (action.command) {
    case 'cover': {
      const site = action.site == null ? null : checkedSite(action.site)
      const creating = site && !Object.hasOwn(sites, site)
      const previous = site && !creating ? sites[site] : exportSettings({ ...stored, configuration: stored.configuration ?? 'custom' }).cover
      if (!object(action.changes)) throw new Error('Invalid cover changes.')
      const cover = savedCover({ ...previous, ...action.changes }, !!site, creating || action.ipChecked ? undefined : previous)
      const changes = site ? { sites: { ...sites, [site]: cover } } : cover
      if (site && Object.keys(changes.sites).length > 1000) throw new Error('At most 1,000 site rules are supported.')
      const checked = action.ipChecked
      if (cover.configuration === 'ipAddress' && Number.isSafeInteger(checked) && checked > 0 && checked <= now) {
        if (checked < (stored.ipStatus?.checked ?? 0)) throw new Error('IP location changed. Choose Match my IP address again.')
        const { timezone, locale, lat, lon } = cover
        Object.assign(changes, followIp({ ...stored, ...changes }, { timezone, locale, lat, lon }))
        changes.ipStatus = { checked, lastSuccess: checked, source: 'GeoJS' }
      }
      return changes
    }
    case 'removeSite':
      delete sites[checkedSite(action.site)]
      return { sites }
    case 'profile': {
      const name = limited(action.name, 80, 'profile name')
      const profiles = { ...stored.profiles, [name]: savedCover(action.cover) }
      if (Object.keys(profiles).length > 100) throw new Error('At most 100 profiles are supported.')
      return { profiles }
    }
    case 'removeProfile': {
      const profiles = { ...stored.profiles }
      delete profiles[limited(action.name, 80, 'profile name')]
      return { profiles }
    }
    case 'import': {
      const entries = importPlan(stored, action.data)
      const fields = ['kind', 'name', 'before', 'after', ...COVER_FIELDS]
      if (JSON.stringify(entries, fields) !== JSON.stringify(action.preview, fields)) throw new Error('Settings changed. Preview the import again.')
      return entries.length ? applyImport(stored, entries, false) : {}
    }
    case 'undoImport':
      if (!stored.importUndo) throw new Error('No import to undo.')
      return applyImport(stored, stored.importUndo, true)
    case 'recoverSite': {
      const site = checkedSite(action.site)
      const effective = coverFor(site, stored)
      if (!effective.useDebuggerApi) throw new Error('This site is already using Stealth.')
      const fields = Object.fromEntries(COVER_FIELDS.filter((key) => effective[key] !== undefined).map((key) => [key, effective[key]]))
      return settingsChange(stored, { command: 'cover', site, changes: { ...fields, useDebuggerApi: false, sealWebRtc: !!effective.site && !!effective.sealWebRtc } })
    }
    case 'expire':
      return { sites: Object.fromEntries(Object.entries(sites).filter(([, rule]) => !rule.expiresAt || rule.expiresAt > now)) }
    case 'ip': {
      const prior = stored.ipStatus ?? {}
      const status = action.status
      if (status && status.checked < (prior.checked ?? prior.lastSuccess ?? 0)) return {}
      const changes = action.cover ? followIp(stored, action.cover) : {}
      if (status) changes.ipStatus = { ...status, lastSuccess: Math.max(prior.lastSuccess ?? 0, status.lastSuccess ?? 0) }
      return changes
    }
    default:
      throw new Error('Unknown settings request.')
  }
}

export const settingsWriter = (storage) => {
  let pending = Promise.resolve()
  return (action) => {
    const write = pending.then(async () => {
      const keys = [...SETTINGS_KEYS]
      if (action.command === 'undoImport') keys.push('importUndo')
      if (action.command === 'ip' || action.ipChecked) keys.push('ipStatus')
      const stored = await storage.get(keys)
      const changes = settingsChange(stored, action)
      if (Object.keys(changes).some((key) => JSON.stringify(changes[key]) !== JSON.stringify(stored[key]))) await storage.set(changes)
      return { ...stored, ...changes }
    })
    pending = write.catch(() => {})
    return write
  }
}

export const saveSettings = async (action) => {
  const answer = await chrome.runtime.sendMessage({ settings: action })
  if (!answer?.ok) throw new Error(answer?.error ?? 'Could not save settings. Try again.')
  return answer.stored
}

export const lookupIp = async () => {
  const answer = await chrome.runtime.sendMessage({ lookupIp: true })
  if (!answer?.ok) throw new Error(answer?.error ?? 'Could not look up your IP address.')
  return { cover: answer.cover, checked: answer.checked }
}

export const recoverDeep = async (tabId, site) => {
  const answer = await chrome.runtime.sendMessage({ recoverDeep: tabId, site })
  if (!answer?.ok) throw new Error(answer?.error ?? 'Could not recover this tab.')
}
