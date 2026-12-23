import { applyDebugger, forgetChild, forgetDebugger, frameMoved, reclaim, startChild } from './debugger.js'
import { coverFor, coverKey, followsIp, isActive, pageCover, sameZone, siteKey, userScriptsAvailable } from './sites.js'
import { failed, report } from './protection.js'
import stealth from './stealth.js'

function checkInactive() {
  return { state: globalThis[Symbol.for('alibi.stealth')] ? 'reload-required' : 'off' }
}

export function watchNavigation(getSettings, policies) {
  // Deep mode: CDP emulation per tab, re-aimed whenever the tab heads to another site.
  // Accurate, but Chrome shows the "started debugging" banner while attached.
  const deepCover = async (url) => {
    const current = await getSettings()
    const cover = coverFor(siteKey(url ?? '') ?? '', current)
    // A Stealth site: a tab that comes from a Deep one is detached. With no Deep site at all, none is attached.
    if (!cover.useDebuggerApi) return {}
    // As in Stealth: an IP cover on the Mac's own zone leaves the zone live, whichever name each gives it.
    return followsIp(cover) && sameZone(cover.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone) ? { ...cover, timezone: null } : cover
  }
  const aimTab = async (tabId, url, replacing = false) => {
    try {
      const cover = await deepCover(url)
      const result = await applyDebugger(tabId, cover, replacing)
      if (result === 'unreachable') return result
      if (cover.useDebuggerApi) await report(tabId, { state: isActive(cover) ? 'applied' : 'off', mode: 'Deep', key: coverKey(cover),
        detail: isActive(cover) ? 'Browser overrides applied. Run diagnostics to check what the page observes.' : 'No location cover is configured for this site.' })
    } catch (error) {
      await failed(tabId, error)
    }
  }
  const reconcileTabs = async (old, current) => {
    const aimed = []
    for (const tab of await chrome.tabs.query({})) {
      const host = siteKey(tab.url ?? '')
      if (!host) continue
      const previous = coverFor(host, old, 0)
      const next = coverFor(host, current)
      if (coverKey(previous) === coverKey(next) && old.sealWebRtc === current.sealWebRtc) continue
      if (previous.useDebuggerApi && next.useDebuggerApi && !!previous.sealWebRtc === !!next.sealWebRtc && !!old.sealWebRtc === !!current.sealWebRtc) {
        await aimTab(tab.id, tab.url)
        aimed.push(tab)
      }
      else await report(tab.id, { state: 'reload-required', detail: "Settings changed. Reload to replace this document's cover." })
    }
    // Tabs can share a renderer, which refuses one tab a new cover while another still holds the old one.
    for (const tab of aimed) await aimTab(tab.id, tab.url)
  }
  // The new tab page and other browser pages can't be debugged, so leaving one, Deep could only attach
  // once the site was already loading: its first scripts and cross-site frames would miss the cover.
  // Instead the tab is parked on about:blank, attached and armed there, then sent on with
  // location.replace, which also takes the blank page back out of history. Everything that leaves
  // these pages is a plain GET (typed address, tile, search), so re-issuing it loses nothing.
  const bouncing = new Set()
  const committedBlank = (tabId) =>
    new Promise((resolve) => {
      const done = () => (chrome.webNavigation.onCommitted.removeListener(listener), clearTimeout(timer), resolve())
      const listener = (d) => d.tabId === tabId && d.frameId === 0 && d.url === 'about:blank' && done()
      const timer = setTimeout(done, 2000)
      chrome.webNavigation.onCommitted.addListener(listener)
    })
  const bounce = async (tabId, url, cover) => {
    bouncing.add(tabId)
    try {
      const committed = committedBlank(tabId)
      await chrome.tabs.update(tabId, { url: 'about:blank' })
      await committed
      await applyDebugger(tabId, cover, true)
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: `location.replace(${JSON.stringify(url)})` })
    } catch {
      chrome.tabs.update(tabId, { url }).catch(() => {}) // never strand the tab on the blank page
    } finally {
      bouncing.delete(tabId)
    }
  }

  // Where each tab's frames last committed. A frame that stays in its process leaves every renderer's
  // cover as it was, and most do: an ad that reloads, a link within a site. The address alone can't tell:
  // a sandboxed page moves out of its own site's process.
  const documents = new Map()
  const originOf = (url) => { try { return new URL(url).origin } catch { return null } }
  // A frame in its parent's process, or not seen before, is no target of its own yet: it holds no cover.
  const ownDocument = (tabId, frameId) => {
    const frames = documents.get(tabId)
    const known = frames?.get(frameId)
    return known && known.processId !== frames.get(known.parentFrameId)?.processId ? known : null
  }
  const commit = ({ tabId, frameId, parentFrameId, processId, url }) => {
    const known = frameId ? ownDocument(tabId, frameId) : documents.get(tabId)?.get(0) ?? {}
    if (!frameId || !documents.has(tabId)) documents.set(tabId, new Map())
    documents.get(tabId).set(frameId, { processId, parentFrameId, origin: originOf(url) })
    if (known && known.processId !== processId) frameMoved(tabId)
  }

  // Earliest chance: a new tab, while it still shows the blank page its first navigation leaves.
  chrome.tabs.onCreated.addListener((tab) => aimTab(tab.id, tab.pendingUrl ?? tab.url))
  chrome.webNavigation.onBeforeNavigate.addListener(async ({ tabId, frameId, url }) => {
    if (frameId !== 0) {
      // Chrome holds these commands until the frame commits, so they reach it in the renderer it moves to.
      const known = ownDocument(tabId, frameId)
      if (known && known.origin !== originOf(url)) reclaim(tabId)
      return
    }
    if (bouncing.has(tabId)) return
    await report(tabId, { state: 'configured', detail: "Applying this page's cover." })
    if ((await aimTab(tabId, url, true)) === 'unreachable' && /^https?:/.test(url)) bounce(tabId, url, await deepCover(url))
  })
  // Again at commit, for anything that still slipped past. An unchanged cover is a no-op, so this
  // never disturbs a tab that's already right.
  chrome.webNavigation.onCommitted.addListener((details) => {
    commit(details)
    if (details.frameId === 0 && !bouncing.has(details.tabId)) return aimTab(details.tabId, details.url)
  })
  // Cross-site iframes and workers wait, paused, for the cover of the page they sit in.
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method === 'Target.detachedFromTarget') forgetChild(source.tabId, params.sessionId)
    if (method !== 'Target.attachedToTarget') return
    startChild(source, params, async () => (await deepCover((await chrome.tabs.get(source.tabId)).url)))
      .catch((error) => failed(source.tabId, error))
  })
  chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
    forgetDebugger(tabId)
    failed(tabId, new Error(`Deep mode detached (${reason}). Reload to apply it again.`))
  })
  chrome.tabs.onRemoved.addListener((tabId) => {
    forgetDebugger(tabId)
    documents.delete(tabId)
    chrome.storage.session.remove(`protection-${tabId}`)
  })

  // Always check this document, even if a registration completed after it started loading.
  chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId, url, documentId }) => {
    try {
      const current = await getSettings()
      const topUrl = frameId === 0 ? url : (await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null))?.url
      const host = siteKey(topUrl ?? url)
      if (!host) return
      const effective = coverFor(host, current)
      const cover = pageCover(current, host, await policies.browserSeal)
      if (!cover && (effective.useDebuggerApi || frameId !== 0)) return
      const results = await chrome.scripting.executeScript({
        target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] },
        world: 'MAIN', injectImmediately: true, func: cover ? stealth : checkInactive, args: cover ? [cover] : [],
      })
      if (frameId === 0 && !effective.useDebuggerApi) {
        const result = results[0]?.result
        await report(tabId, { state: result?.state ?? 'off', mode: 'Stealth', key: coverKey(effective),
          detail: result?.state === 'reload-required' ? 'Reload to replace the previous cover.' : result?.early
            ? 'Applied at document start. Stealth has worker and frame limits.' : cover
            ? 'Applied after navigation. Early scripts may have read real values.' : 'No location cover is configured for this site.' })
      }
      if (cover && !(await policies.userScriptReady) && userScriptsAvailable()) policies.syncUserScript()
    } catch (error) {
      if (frameId === 0 && /^https?:/.test(url)) failed(tabId, error, 'Stealth')
    }
  })
  return reconcileTabs
}
