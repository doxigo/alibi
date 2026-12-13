import { checkedCover, followsIp, holdsPlace, ipCover, IP_MAX_AGE, systemCover } from './sites.js'

export function startCompanion(writeSettings) {
  // "Match my IP address" follows the connection. While any cover uses it, Alibi keeps a native port
  // open to Whereabouts, the companion Mac app, or on Windows and Linux to Alibi Companion (companion/),
  // which answers to the same name. Either one reports each new VPN exit the moment it sees one.
  // The open port also keeps this worker alive. Without them (not installed, not running, or a
  // store build without the permission) GeoJS is asked again every minute instead, so a new exit
  // moves the cover within a minute. Pages pick it up when they next load, except a time zone that
  // Whereabouts moves on the Mac, which reaches open pages live (see stealth.js).
  //
  // Alibi says whether it's following the IP ({ following }) the moment the port opens, so a companion
  // that looks the connection up itself asks GeoJS nothing while no cover needs it. A companion that can
  // keep the system's own clock on Alibi's location right now (Whereabouts, Alibi Companion on Windows,
  // with Follow Alibi's location on) says so in its hello ({ hello, accepts: ['cover'] }), and says hello
  // again if that changes. Alibi then sends it the All sites cover whenever it changes ({ cover }), and
  // keeps the port open while that cover is a place, which the companion holds only for as long as the
  // port stays open. It answers with the zone it holds the system on ({ system }), which the popup shows;
  // pages keep their own cover either way. One that says no hello, such as an older Whereabouts, gets no
  // cover, as before.
  const IP_ALARM = 'matchIp'
  const COMPANION_ALARM = 'companion' // retries the port while a place waits for a companion that isn't up
  const WHEREABOUTS = 'com.doxigo.whereabouts'
  let port = null
  let lastCompanionSuccess = 0
  let heardHello = false // the host on `port` said hello
  let takesCovers = false // and takes the All sites cover
  let saidFollowing = null // what `port` was last told about following the IP
  let posted = null // the cover last sent over `port`, as JSON
  let probing = null // a timer while a port opened only to see whether a companion answers

  const refreshLocation = async () => {
    const checked = Date.now()
    let cover
    try {
      cover = await ipCover()
    } catch (error) {
      await writeSettings({ command: 'ip', status: { checked, source: 'GeoJS', error: error.message } })
      return
    }
    await writeSettings({ command: 'ip', cover, status: { lastSuccess: checked, checked, source: 'GeoJS' } })
  }
  const companionLocation = async (message) => {
    const now = Date.now()
    const status = message?.lookupStatus ?? { checked: now, lastSuccess: now }
    if (!Number.isSafeInteger(status.checked) || status.checked <= 0 || !Number.isSafeInteger(status.lastSuccess) ||
        status.lastSuccess < 0 || status.lastSuccess > status.checked) return
    const checked = Math.min(now, status.checked)
    const update = { checked, source: 'companion' }
    let cover
    if (status.failed) update.error = 'Companion location lookup failed.'
    else {
      try {
        cover = checkedCover(message)
        update.lastSuccess = Math.min(checked, status.lastSuccess)
      } catch {
        update.error = 'Companion location is incomplete or invalid.'
      }
    }
    const { ipStatus } = await writeSettings({ command: 'ip', cover, status: update })
    if (ipStatus.source === 'companion' && ipStatus.checked === checked) lastCompanionSuccess = cover ? update.lastSuccess : 0
  }
  const post = (message) => {
    try {
      port?.postMessage(message)
    } catch {} // the port closed meanwhile
  }
  // Tells the host whether a cover follows the IP, and a companion that takes it the All sites cover,
  // whenever either changes.
  const tellCompanion = async () => {
    if (!port) return
    const stored = await chrome.storage.local.get(['configuration', 'timezone', 'locale', 'sites'])
    const following = followsIp(stored)
    if (following !== saidFollowing) {
      saidFollowing = following
      post({ following, lookupStatus: true })
    }
    if (!takesCovers) return
    const cover = systemCover(stored)
    const json = JSON.stringify(cover)
    if (json === posted) return
    posted = json
    post({ cover })
  }
  const hello = async ({ accepts }) => {
    heardHello = true
    const takes = Array.isArray(accepts) && accepts.includes('cover')
    if (takes !== takesCovers) posted = null // starting to take covers: it gets the current one
    takesCovers = takes
    if ((await chrome.storage.local.get('companion')).companion !== takesCovers) await chrome.storage.local.set({ companion: takesCovers })
    await syncIpAlarm()
  }
  // The zone the companion holds the system on, or null, for the popup to show.
  const systemHeld = async (zone) => {
    const systemZone = typeof zone === 'string' && zone ? zone : null
    if (((await chrome.storage.local.get('systemZone')).systemZone ?? null) !== systemZone) await chrome.storage.local.set({ systemZone })
  }
  const forgetPort = () => {
    port = null
    lastCompanionSuccess = 0
    heardHello = takesCovers = false
    saidFollowing = posted = null
    systemHeld(null).catch(console.error)
  }
  const connectWhereabouts = () => {
    if (port || !chrome.runtime.connectNative) return
    port = chrome.runtime.connectNative(WHEREABOUTS)
    port.onMessage.addListener((message) => {
      if (!message || typeof message !== 'object') return
      if (message.hello) return hello(message).catch(console.error)
      if ('system' in message) return systemHeld(message.system).catch(console.error)
      return companionLocation(message).catch(console.error)
    })
    port.onDisconnect.addListener(() => {
      // Not installed, or the app quit: the alarms take over and retry.
      const missing = /not found/i.test(chrome.runtime.lastError?.message ?? '')
      forgetPort()
      if (missing) chrome.storage.local.remove('companion')
    })
    tellCompanion().catch(console.error)
  }
  const closePort = () => {
    port?.disconnect() // fires no onDisconnect on this side
    forgetPort()
  }
  // Opens the port for a moment to see whether a companion answers, and whether it takes the cover:
  // when the browser starts, when Alibi is installed or updated, and when a place is chosen while no
  // companion is known to take it (it may have started to: Follow Alibi's location switched on). The host
  // that's started asks GeoJS nothing, since no cover follows the IP then.
  const probeCompanion = () => {
    if (port || probing || !chrome.runtime.connectNative) return
    connectWhereabouts()
    probing = setTimeout(async () => {
      probing = null
      if (port && !heardHello && (await chrome.storage.local.get('companion')).companion === undefined) {
        await chrome.storage.local.set({ companion: false })
      }
      syncIpAlarm().catch(console.error)
    }, 3000)
  }
  const syncIpAlarm = async () => {
    const stored = await chrome.storage.local.get(['configuration', 'timezone', 'sites', 'companion'])
    const following = followsIp(stored)
    // A companion holds a place only while its port is open.
    const holding = stored.companion === true && holdsPlace(stored)
    if (following || holding) connectWhereabouts()
    else if (port && !probing) closePort()
    tellCompanion().catch(console.error)
    if (!following) await chrome.alarms.clear(IP_ALARM)
    else if (!(await chrome.alarms.get(IP_ALARM))) await chrome.alarms.create(IP_ALARM, { periodInMinutes: 1 })
    if (following || !holding) await chrome.alarms.clear(COMPANION_ALARM)
    else if (!(await chrome.alarms.get(COMPANION_ALARM))) await chrome.alarms.create(COMPANION_ALARM, { periodInMinutes: 1 })
    return following
  }
  const refreshIpCovers = async () => {
    if (!(await syncIpAlarm()) || Date.now() - lastCompanionSuccess < IP_MAX_AGE) return
    await refreshLocation()
  }
  syncIpAlarm().catch(console.error)
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === IP_ALARM) return refreshIpCovers().catch(console.error)
    if (name === COMPANION_ALARM) return syncIpAlarm().catch(console.error)
  })
  chrome.runtime.onStartup.addListener(() => {
    refreshIpCovers().catch(console.error)
    probeCompanion()
  })
  const checkCompanion = async () => {
    const stored = await chrome.storage.local.get(['configuration', 'timezone', 'companion'])
    if (stored.companion !== true && holdsPlace(stored)) probeCompanion()
  }
  return { syncIpAlarm, probeCompanion, checkCompanion }
}
