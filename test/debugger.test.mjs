import assert from 'node:assert/strict'
const calls = []
let fail = false
globalThis.chrome = {
  runtime: { getManifest: () => ({ permissions: [] }) },
  debugger: {
    attach: async ({ tabId }) => calls.push(['attach', tabId]),
    detach: async ({ tabId }) => calls.push(['detach', tabId]),
    sendCommand: async (target, method, params) => {
      calls.push([method, target.tabId, params])
      if (fail && method === 'Emulation.setTimezoneOverride' && params.timezoneId) throw new Error('override refused')
    },
  },
}
const { applyDebugger, forgetDebugger, frameMoved, reclaim, startChild } = await import('../js/debugger.js')
const cover = { timezone: 'Asia/Tokyo', locale: 'ja-JP', lat: 0, lon: 0 }
await applyDebugger(1, cover, true)
assert.deepEqual(calls.find(([method]) => method === 'Emulation.setGeolocationOverride')[2], { latitude: 0, longitude: 0, accuracy: 1 })
const appliedCalls = calls.length
await applyDebugger(1, cover, true)
assert.equal(calls.length, appliedCalls)
fail = true
await assert.rejects(applyDebugger(2, cover), /override refused/)
fail = false
await applyDebugger(2, cover)
assert.equal(calls.filter(([method, id, params]) => method === 'Emulation.setTimezoneOverride' && id === 2 && params.timezoneId).length, 2)
await applyDebugger(1, {})
assert.deepEqual(calls.filter(([method]) => method === 'detach'), [['detach', 1]])
await startChild({ tabId: 2 }, { sessionId: 'worker', waitingForDebugger: true, targetInfo: { type: 'worker' } }, async () => cover)
assert.equal(calls.at(-1)[0], 'Runtime.runIfWaitingForDebugger')
fail = true
await assert.rejects(startChild({ tabId: 2 }, { sessionId: 'failed-worker', waitingForDebugger: true, targetInfo: { type: 'worker' } }, async () => cover), /override refused/)
assert.equal(calls.at(-1)[0], 'Runtime.runIfWaitingForDebugger', 'failed child must still resume')
fail = false
const beforeRetry = calls.length
await applyDebugger(2, cover)
assert.ok(calls.length > beforeRetry, 'child failure must invalidate the applied cache')
forgetDebugger(2)
await applyDebugger(2, cover)
assert.equal(calls.filter(([method, id]) => method === 'attach' && id === 2).length, 2)
console.log('ok debugger errors, retry, zero coordinates, child resume and per-tab ownership')

// One renderer for tabs 10 and 11, with Chrome's rules: the first to set a locale or zone holds it, a
// second is refused any locale, and a different zone.
const status = {}
const renderer = {}
chrome.storage = { session: { set: async (change) => Object.assign(status, change) } }
chrome.debugger.sendCommand = async ({ tabId }, method, params) => {
  const [field, value] = method === 'Emulation.setLocaleOverride' ? ['locale', params.locale] : method === 'Emulation.setTimezoneOverride' ? ['zone', params.timezoneId] : []
  if (method === 'Runtime.evaluate') return { result: { value: renderer.locale?.value ?? 'en-US' } }
  if (!field) return
  const held = renderer[field]
  if (held && held.tabId !== tabId) {
    if (field === 'zone' && [held.value, ''].includes(value)) return
    throw new Error(`Another ${field} override is already in effect`)
  }
  renderer[field] = value ? { tabId, value } : undefined
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 20))
const leave = async (tabId) => {
  for (const field of ['locale', 'zone']) if (renderer[field]?.tabId === tabId) delete renderer[field]
  forgetDebugger(tabId)
  await settled()
}
forgetDebugger(2)
await applyDebugger(10, cover)
await applyDebugger(11, cover)
await settled()
assert.deepEqual(status, {}, 'a refused target that shows its cover has not failed')
await leave(10)
assert.deepEqual(renderer.locale, { tabId: 11, value: 'ja-JP' }, 'the cover is claimed again once its holder is gone')
assert.equal(status['protection-11'].state, 'partial', 'the gap is reported')
await applyDebugger(10, { ...cover, locale: 'en-US' })
await settled()
assert.equal(status['protection-10'].state, 'failed', "another tab's locale is a failure, even in the same zone")
await assert.rejects(applyDebugger(10, { ...cover, timezone: 'Europe/Oslo' }), /already in effect/)
await applyDebugger(10, cover)
await applyDebugger(11, { ...cover, locale: 'nb-NO' })
await settled()
assert.match(status['protection-10'].detail, /locale override is already in effect/, "a holder's new cover fails the others")
console.log('ok shared renderers: covered guests, a holder that leaves, conflicting covers')

// Tab 11 holds the renderer again, 10 is its guest. The holder leaves right after refusing the guest.
forgetDebugger(10)
await applyDebugger(11, cover)
await applyDebugger(10, cover)
await settled()
const emulated = chrome.debugger.sendCommand
let sent = 0
chrome.debugger.sendCommand = async (target, method, params) => {
  sent++
  if (method === 'Runtime.evaluate' && target.tabId === 10 && renderer.locale?.tabId === 11) delete renderer.locale, delete renderer.zone
  return emulated(target, method, params)
}
reclaim(10)
await settled()
assert.equal(status['protection-10'].state, 'partial', 'a holder leaving mid-check is a gap, not a conflict')
assert.deepEqual(renderer.locale, { tabId: 10, value: 'ja-JP' })
// Only what an event can have changed is checked again.
sent = 0
frameMoved(99)
await settled()
assert.equal(sent, 0, 'a tab without a debugger holds nothing')
reclaim(10)
await settled()
assert.equal(sent, 3, 'one tab: its zone, its locale and what it shows')
sent = 0
await applyDebugger(10, cover, true)
await settled()
assert.equal(sent, 4, 'an unchanged cover before a navigation: auto-attach, then that tab alone')
sent = 0
frameMoved(10)
await settled()
assert.equal(sent, 6, 'a frame that left its process: every Deep tab')
console.log('ok a holder that leaves mid-check, and rechecks kept to what changed')
