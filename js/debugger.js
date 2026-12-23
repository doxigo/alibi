import { failed, report } from './protection.js'
import { hasCoordinates, isActive, languagesFor } from './sites.js'

// Cross-site iframes and workers run in their own renderer, which the tab's own emulation never
// reaches. Auto-attaching hands each one to us; with `pause` it is held at birth until it has the
// tab's cover. Chrome can leave a cross-site iframe stuck loading forever, never announcing it, if
// auto-attach is switched on while that iframe is mid-navigation. So it is only switched on when
// nothing can be mid-load: just before the tab's page is replaced, or inside a paused child.
const autoAttach = (target, pause) =>
  send(target, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: pause, flatten: true })

// The cover CDP currently holds for each tab, as { key, cover }. Overrides survive navigations, so
// an unchanged cover isn't resent, except by `reclaim`.
// Frames and workers take this cover too, since they belong to the tab's page.
const applied = new Map()
// Tabs whose auto-attach is on. It persists in Chrome, so it is switched on once, never re-sent.
const armed = new Set()
const attached = new Set()
const children = new Map()
const pending = new Map()
const desired = new Map()
const childErrors = new Map()

const send = (target, method, params) => chrome.debugger.sendCommand(target, method, params).catch((error) => {
  if (/only available to trusted clients/.test(error.message)) {
    throw new Error('This browser blocks Deep mode overrides. Choose Stealth and reload; its documented worker and frame limits apply.')
  }
  throw error
})

// The browser's own user agent and client hints, re-sent unchanged: an override that sets only
// Accept-Language would otherwise blank navigator.userAgentData, a giveaway of its own.
const userAgent = (async () => {
  const data = navigator.userAgentData
  if (!data) return null
  const high = await data.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'wow64'])
  return {
    userAgent: navigator.userAgent,
    userAgentMetadata: {
      brands: data.brands, mobile: data.mobile, platform: data.platform, fullVersionList: high.fullVersionList,
      platformVersion: high.platformVersion, architecture: high.architecture, model: high.model, bitness: high.bitness, wow64: high.wow64,
    },
  }
})()

// Locale and time zone belong to a whole renderer. A page shares its renderer with its workers, and
// frames of one site share theirs, even across tabs. The first target to set them holds them for all,
// and they go when it does. Chrome accepts the same zone from the others, but refuses them any locale,
// even the same one. So that refusal only makes a target a guest: `reclaim` finds out what it shows.
const guests = new Set()
const idOf = ({ tabId, sessionId }) => sessionId ?? tabId
const refused = (error) => /already in effect/.test(error.message)
const claim = (target, { timezone, locale }) => [
  send(target, 'Emulation.setTimezoneOverride', { timezoneId: timezone ?? '' }),
  send(target, 'Emulation.setLocaleOverride', locale ? { locale } : {}).then(() => { guests.delete(idOf(target)) }, (error) => {
    if (!locale || !refused(error)) throw error
    guests.add(idOf(target))
    return error
  }),
]

// Sent back to back, not awaited one by one: CDP runs them in order. Resolves once all have run.
const emulate = (target, { timezone, locale, lat, lon }, worker = false) =>
  Promise.allSettled([
    ...claim(target, { timezone, locale }),
    !worker && send(target, 'Emulation.clearGeolocationOverride'),
    !worker && hasCoordinates({ lat, lon }) && send(target, 'Emulation.setGeolocationOverride', { latitude: lat, longitude: lon, accuracy: 1 }),
    // Sets navigator.language(s) (and the header, which policies.js also sets for timing's sake).
    // Chrome adds the q-values itself.
    // A cover without a locale gets the browser's own list back.
    userAgent.then((ua) => ua && send(target, 'Emulation.setUserAgentOverride', {
      ...ua, acceptLanguage: (locale ? languagesFor(locale) : navigator.languages).join(','),
    })),
  ]).then((results) => {
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  })

// Claims a target's cover again, a no-op where it's intact, then checks the locale it really shows.
// Resolves true for a guest that is refused no longer: it was without a cover until now.
const recheck = async (target, cover, tries = 3) => {
  const guest = guests.has(idOf(target))
  const [, refusal] = await Promise.all(claim(target, cover))
  if (cover.locale) {
    // Refusing side effects keeps this from running, or being seen by, a page's own wrappers.
    const { result } = await send(target, 'Runtime.evaluate', {
      expression: 'Intl.NumberFormat().resolvedOptions().locale', returnByValue: true, throwOnSideEffect: true,
    })
    if (result.value !== cover.locale) {
      // The one that refused it may have left in between. A cover that's really another's refuses it every time.
      if (tries > 1) return recheck(target, cover, tries - 1)
      throw refusal ?? new Error('Another locale override is already in effect')
    }
  }
  return guest && !refusal
}

// A target is left bare when the one that held its renderer's cover goes, and wrong when that one's
// cover changes. So after anything that can do either, every page and frame is rechecked (workers share
// their page's renderer), and a tab with a wrong one has failed. One that only joins a renderer takes
// nothing from the others, so then just that tab, or that frame's session, is. Nothing waits for this:
// Chrome doesn't answer for a paused frame until it has loaded.
// ponytail: "every" is every Deep tab. navigation.js knows each frame's process, if that's ever slow.
let reclaiming
const due = new Set()
const reclaim = (id = 'every') => {
  due.add(id)
  reclaiming ??= setTimeout(() => {
    reclaiming = null
    const ids = new Set(due)
    due.clear()
    for (const [tabId, entry] of applied) {
      if (pending.has(tabId)) continue // that job reclaims when it's done
      const frames = [...(children.get(tabId)?.values() ?? [])].filter(({ worker }) => !worker)
      for (const target of [{ tabId }, ...frames.map((frame) => frame.target)]) {
        if (!ids.has('every') && !ids.has(tabId) && !ids.has(target.sessionId)) continue
        recheck(target, entry.cover).then((late) => {
          if (late && applied.get(tabId) === entry) return report(tabId, { state: 'partial', mode: 'Deep',
            detail: 'This page or one of its frames was without its cover for a moment. Its scripts may have read real values.' })
        }, (error) => {
          // Any other error is a target that has moved on, which reclaims too. Another entry is a newer cover.
          if (!refused(error) || applied.get(tabId) !== entry) return
          applied.delete(tabId)
          return failed(tabId, error)
        })
      }
    }
  })
}

// Deep mode: point the tab's CDP emulation at this cover. A tab with nothing to spoof is
// detached so its banner goes away. `replacing` is true just before the tab's page navigates away.
// Resolves 'unreachable' while the tab shows a browser page (chrome://), which can't be debugged.
// ponytail: Chrome holds renderer commands until a cross-site navigation commits, so when the
// cover *changes* between two sites, a page that arrives instantly (measured at 0ms latency, not
// at 60ms) can run its first inline scripts with the previous cover. Iframes and workers are exact.
const apply = async (tabId, cover, replacing) => {
  childErrors.delete(tabId)
  if (!isActive(cover)) {
    if (attached.has(tabId)) await chrome.debugger.detach({ tabId })
    forgetDebugger(tabId)
    return
  }
  if (!attached.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3')
    } catch (error) {
      if (error.message.includes('chrome://')) return 'unreachable'
      // A surviving session after a worker restart must prove it belongs to us.
      await send({ tabId }, 'Runtime.getIsolateId')
    }
    attached.add(tabId)
  }
  if (replacing && !armed.has(tabId)) {
    await autoAttach({ tabId }, true)
    armed.add(tabId)
  }
  const key = JSON.stringify([cover.timezone, cover.locale, cover.lat, cover.lon])
  if (applied.get(tabId)?.key === key) return
  await emulate({ tabId }, cover)
  const coverChildren = () => Promise.all([...(children.get(tabId)?.values() ?? [])].map(({ target, worker }) => emulate(target, cover, worker)))
  await coverChildren().catch(coverChildren) // a new zone is refused until its renderer's holder has it
  if (childErrors.has(tabId)) throw childErrors.get(tabId)
  applied.set(tabId, { key, cover })
}

const applyDebugger = (tabId, cover, replacing = false) => {
  desired.set(tabId, cover)
  let held, entry
  const job = (pending.get(tabId) ?? Promise.resolve()).catch(() => {}).then(() => {
    held = attached.has(tabId)
    entry = applied.get(tabId)
    return apply(tabId, cover, replacing)
  })
  pending.set(tabId, job)
  job.catch(() => applied.delete(tabId)).then(() => {
    if (pending.get(tabId) === job) pending.delete(tabId)
    // Others can only have followed a tab that was attached already, and whose cover is no longer the same.
    reclaim(held && !(entry && applied.get(tabId) === entry) ? 'every' : tabId)
  })
  return job
}

const startChild = async (source, { sessionId, waitingForDebugger, targetInfo }, lookUpCover) => {
  const child = { tabId: source.tabId, sessionId }
  const worker = /worker/.test(targetInfo?.type ?? '')
  if (!children.has(source.tabId)) children.set(source.tabId, new Map())
  children.get(source.tabId).set(sessionId, { target: child, worker })
  let timer
  try {
    const cover = desired.get(source.tabId) ?? applied.get(source.tabId)?.cover ?? await lookUpCover()
    await Promise.race([
      Promise.all([autoAttach(child, waitingForDebugger), emulate(child, cover, worker)]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('A frame or worker could not be covered in time. Reload the tab.')), 1000) }),
    ])
  } catch (error) {
    applied.delete(source.tabId)
    childErrors.set(source.tabId, error)
    throw error
  } finally {
    clearTimeout(timer)
    if (waitingForDebugger) await send(child, 'Runtime.runIfWaitingForDebugger')
    reclaim(sessionId)
  }
}

const forgetChild = (tabId, sessionId) => {
  children.get(tabId)?.delete(sessionId)
  if (!guests.delete(sessionId)) reclaim() // a guest takes nothing with it
}
const forgetDebugger = (tabId) => {
  const held = attached.has(tabId)
  for (const id of [tabId, ...(children.get(tabId)?.keys() ?? [])]) guests.delete(id)
  applied.delete(tabId)
  armed.delete(tabId)
  attached.delete(tabId)
  children.delete(tabId)
  desired.delete(tabId)
  childErrors.delete(tabId)
  if (held) reclaim()
}
// A page or frame went to another process, and may have taken its old renderer's cover along.
const frameMoved = (tabId) => { if (attached.has(tabId)) reclaim() }

export { applyDebugger, forgetChild, forgetDebugger, frameMoved, reclaim, startChild }
