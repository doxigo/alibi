import { coverFor, languagesFor, pageCover, SEALED_POLICY, siteKey, userScriptsAvailable } from './sites.js'
import { report } from './protection.js'
import stealth from './stealth.js'

// Only the selected cover crosses from Chrome's private user-script world into the page.
// The two scripts can start in either order. Both sides finish synchronously at document_start.
function receiveCover(apply) {
  window.addEventListener('alibi-cover', (event) => {
    event.preventDefault()
    const cover = JSON.parse(event.detail)
    if (cover) apply({ ...cover, documentStart: true })
  }, { once: true })
  window.dispatchEvent(new Event('alibi-ready'))
}
function deliverCover(resolve, fallback) {
  const origins = location.ancestorOrigins
  let host = ''
  try { host = new URL(origins?.length ? origins[origins.length - 1] : location.href).hostname } catch {}
  let cover = fallback
  for (let h = host; h; h = h.slice(h.indexOf('.') + 1 || h.length)) {
    const match = resolve(h)
    if (match !== undefined) { cover = match; break }
  }
  const send = () => window.dispatchEvent(new CustomEvent('alibi-cover', { detail: JSON.stringify(cover), cancelable: true }))
  if (send()) window.addEventListener('alibi-ready', send, { once: true })
}

// The Accept-Language header, in both modes: Deep's CDP override can land after a page's own
// request has already left, so the header is set here, in the network layer, where timing can't miss.
// A site rule wins over All sites, and a more specific site over its parent domain.
// Chrome 145 added topDomains. Older browsers can only match the initiating frame.
const ALL_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest',
  'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other']
const headerAction = (locale) =>
  locale
    ? { type: 'modifyHeaders', requestHeaders: [{ header: 'accept-language', operation: 'set',
        value: languagesFor(locale).map((l, i) => (i ? `${l};q=0.9` : l)).join(',') }] }
    : { type: 'allow' } // a site on its real location keeps the browser's own header

// Chrome can return object keys and resource types in a different order.
const ruleKey = ({ priority, action, condition }) => JSON.stringify({ priority, action, condition }, (key, value) => {
  if (key === 'resourceTypes') return [...value].sort()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]]))
})

const updateHeaders = async (rules) => {
  const old = await chrome.declarativeNetRequest.getDynamicRules()
  const remaining = new Map(old.map((rule) => [ruleKey(rule), rule.id]))
  const added = []
  for (const rule of rules) {
    if (!remaining.delete(ruleKey(rule))) added.push(rule)
  }
  if (!remaining.size && !added.length) return
  const used = new Set(old.map((rule) => rule.id))
  let id = 1
  const addRules = added.map((rule) => {
    while (used.has(id)) id++
    return { id: id++, ...rule }
  })
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [...remaining.values()], addRules })
}

export function startPolicies(getSettings) {
  const rtcPolicy = chrome.privacy.network.webRTCIPHandlingPolicy
  const effectiveSeal = async () => {
    if ((await rtcPolicy.get({})).value !== SEALED_POLICY) return false
    return !(await chrome.extension.isAllowedIncognitoAccess()) || (await rtcPolicy.get({ incognito: true })).value === SEALED_POLICY
  }
  let browserSeal = effectiveSeal().catch(() => false)
  const registerUserScript = async () => {
    if (!userScriptsAvailable()) return false
    const [current, sealed] = await Promise.all([getSettings(), browserSeal])
    const fallback = pageCover(current, '', sealed)
    const groups = new Map()
    let active = !!fallback
    for (const [host, rule] of Object.entries(current.sites ?? {})) {
      if (rule.expiresAt && rule.expiresAt <= Date.now()) continue
      const cover = pageCover(current, host, sealed)
      active ||= !!cover
      const deadline = rule.expiresAt ? `if(Date.now()>=${JSON.stringify(rule.expiresAt)})return;` : ''
      const result = `${deadline}return ${JSON.stringify(cover)};`
      if (!groups.has(result)) groups.set(result, [])
      groups.get(result).push(`case ${JSON.stringify(host)}:`)
    }
    const scripts = []
    const add = (id, world, code) => scripts.push({ id, world, matches: ['<all_urls>'], allFrames: true, runAt: 'document_start', js: [{ code }] })
    if (active && groups.size) {
      const cases = Array.from(groups, ([result, labels]) => labels.join('') + result).join('')
      add('alibi-selector', 'USER_SCRIPT', `(${deliverCover})(h=>{switch(h){${cases}}},${JSON.stringify(fallback)})`)
      add('stealth', 'MAIN', `(${receiveCover})(${stealth})`)
    } else if (active) add('stealth', 'MAIN', `(${stealth})(${JSON.stringify({ ...fallback, documentStart: true })})`)
    const existing = await chrome.userScripts.getScripts({ ids: ['stealth', 'alibi-selector'] })
    const create = scripts.filter((script) => !existing.some((old) => old.id === script.id))
    const update = scripts.filter((script) => existing.some((old) => old.id === script.id && old.js?.[0]?.code !== script.js[0].code))
    const remove = existing.filter((old) => !scripts.some((script) => script.id === old.id)).map(({ id }) => id)
    if (create.length) await chrome.userScripts.register(create)
    if (update.length) await chrome.userScripts.update(update)
    if (remove.length) await chrome.userScripts.unregister({ ids: remove })
    return active
  }
  // Serialize registration updates without removing the working script.
  let userScriptReady = registerUserScript().catch(() => false)
  const syncUserScript = () =>
    (userScriptReady = userScriptReady.then(registerUserScript).catch((e) => (console.error(e), false)))

  let installedHeaders
  const syncHeaderRules = async () => {
    const { locale, sites = {} } = await getSettings()
    const now = Date.now()
    const active = Object.entries(sites).filter(([, rule]) => !rule.expiresAt || rule.expiresAt > now)
    const key = JSON.stringify([locale, active.map(([host, rule]) => [host, rule.locale])])
    if (key === installedHeaders) return
    const scope = chrome.declarativeNetRequest.RuleConditionKeys?.TOP_DOMAINS ? 'topDomains' : 'initiatorDomains'
    const rules = []
    if (locale) rules.push({ priority: 1, action: headerAction(locale), condition: { resourceTypes: ALL_TYPES } })
    for (const [site, cover] of active) {
      const priority = 1 + site.split('.').length
      const action = headerAction(cover.locale)
      rules.push(
        { priority, action, condition: { requestDomains: [site], resourceTypes: ['main_frame'] } },
        { priority, action, condition: { [scope]: [site], resourceTypes: ALL_TYPES.slice(1) } },
      )
    }
    await updateHeaders(rules)
    installedHeaders = key
  }
  let headerRulesReady = Promise.resolve()
  const syncHeaders = () => {
    headerRulesReady = headerRulesReady.then(async (previous) => {
      try {
        await syncHeaderRules()
        if (previous !== null) await chrome.storage.session.remove('headerError')
        return null
      } catch (error) {
        console.error(error)
        const detail = 'Accept-Language rules could not be updated. The browser may send a different language.'
        await chrome.storage.session.set({ headerError: detail }).catch(console.error)
        return detail
      }
    })
    return headerRulesReady
  }
  syncHeaders()

  // WebRTC asks a STUN server, over UDP, which address it sees. UDP can go around a proxy, or a VPN that
  // doesn't take every route, and the answer is the real IP, which the page can read. Sealed, Chrome sends
  // WebRTC through the proxy only, or with no proxy over TCP alone, which the VPN carries, and asks no STUN
  // server. It's one browser-wide setting, so it holds for every site, in either mode. While it's off, a site
  // can still seal WebRTC on its own: its pages then keep WebRTC to TCP relays themselves (stealth.js).
  const syncWebRtc = async () => {
    const { sealWebRtc } = await chrome.storage.local.get('sealWebRtc')
    const { levelOfControl, value } = await rtcPolicy.get({})
    if (!sealWebRtc) await rtcPolicy.clear({})
    else if (levelOfControl === 'controllable_by_this_extension' || levelOfControl === 'controlled_by_this_extension' && value !== SEALED_POLICY) {
      await rtcPolicy.set({ value: SEALED_POLICY })
    }
  }
  rtcPolicy.onChange.addListener(async ({ levelOfControl }) => {
    const previous = browserSeal
    browserSeal = effectiveSeal().catch(() => false)
    const [before, after, current] = await Promise.all([previous, browserSeal, getSettings()])
    if (current.sealWebRtc && levelOfControl === 'controllable_by_this_extension') syncWebRtc().catch(console.error)
    if (before === after) return
    syncUserScript()
    for (const tab of await chrome.tabs.query({})) {
      const cover = coverFor(siteKey(tab.url ?? '') ?? '', current)
      if (cover.site && cover.sealWebRtc) await report(tab.id, { state: 'reload-required', detail: 'WebRTC policy changed. Reload to update the site relay protection.' })
    }
  })
  syncWebRtc().catch(console.error)

  return {
    syncUserScript, syncHeaders, syncWebRtc,
    get browserSeal() { return browserSeal },
    get userScriptReady() { return userScriptReady },
    get headersReady() { return headerRulesReady },
  }
}
