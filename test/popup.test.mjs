import assert from 'node:assert/strict'

const noop = () => {}
const elements = new Map()
const element = (selector) => {
  if (!elements.has(selector)) elements.set(selector, {
    get value() { return this.text ?? '' },
    set value(value) { this.text = String(value) },
    dataset: {}, style: { setProperty: noop }, classList: { toggle: noop, add: noop, remove: noop },
    setAttribute: noop, appendChild: noop, getBoundingClientRect: noop, contains: () => false, focus: noop,
    addEventListener(event, listener) { this[event] = listener },
  })
  return elements.get(selector)
}
globalThis.document = { querySelector: element, querySelectorAll: () => [], createElement: element }
globalThis.window = element('window')
globalThis.matchMedia = () => ({ matches: true })
globalThis.requestAnimationFrame = globalThis.setInterval = noop
const timers = new Set()
globalThis.setTimeout = (fn) => { timers.add(fn); return fn }
globalThis.clearTimeout = (fn) => timers.delete(fn)

const host = 'example.test'
const stored = { configuration: 'browserDefault', sites: { [host]: { configuration: 'custom', timezone: 'Europe/Oslo' } } }
const actions = [], navigations = []
let writeGate, lookupGate, statusGate, onChange, statusReads = 0, status = { state: 'configured' }
globalThis.chrome = {
  runtime: {
    getManifest: () => ({ permissions: [] }), getURL: (url) => url,
    async sendMessage(message) {
      if (message.status) { statusReads++; return statusGate?.promise ?? { status } }
      if (message.lookupIp) return lookupGate.promise
      if (!message.settings) return
      const { command, site, changes } = message.settings
      actions.push(message.settings)
      if (writeGate) await writeGate.promise
      if (command === 'removeSite') delete stored.sites[site]
      else if (site) stored.sites[site] = { ...stored.sites[site], ...changes }
      else Object.assign(stored, changes)
      return { ok: true, stored: structuredClone(stored) }
    },
  },
  storage: { local: { get: async () => structuredClone(stored) }, onChanged: { addListener: (fn) => { onChange = fn } } },
  tabs: {
    query: async () => [{ id: 7, url: `https://${host}/` }],
    reload: async (id) => navigations.push(id),
    create: async ({ url }) => navigations.push(url),
  },
  extension: {},
  privacy: { network: { webRTCIPHandlingPolicy: { get: async () => ({ value: 'default' }), onChange: { addListener: noop } } } },
}
await import('../js/popup.js')
const select = (value) => {
  const preset = element('select[name="configuration"]')
  preset.value = value
  return preset.change()
}
const typeZone = () => {
  const zone = element('input[name="timeZone"]')
  zone.value = 'Asia/Tokyo'
  zone.input()
  assert.equal(timers.size, 1)
}

for (const choice of ['browserDefault', 'berlin']) {
  typeZone()
  await select(choice)
  assert.equal(timers.size, 0)
  assert.equal(stored.sites[host].configuration, choice)
}
typeZone()
await element('#removeSiteRule').click()
assert.equal(timers.size, 0)
assert.equal(stored.sites[host], undefined)
assert.deepEqual(actions.map(action => action.command), ['cover', 'cover', 'removeSite'])

await element('#addSiteRule').click()
typeZone()
stored.sites = {}
await onChange({ sites: { newValue: {} } }, 'local')
assert.equal(timers.size, 0, 'an expired or externally removed rule must stay removed')

element('#scopeAll').click()
for (const [button, expected] of [['#reloadButton', 7], ['#manageButton', 'html/manage.html?tab=7']]) {
  writeGate = Promise.withResolvers()
  const save = select('berlin')
  const navigate = element(button).click()
  await new Promise(setImmediate)
  assert.deepEqual(navigations, [], 'navigation must wait for an in-flight save')
  writeGate.resolve()
  await Promise.all([save, navigate])
  assert.equal(navigations.shift(), expected)
}
writeGate = Promise.withResolvers()
typeZone()
const failedReload = element('#reloadButton').click()
writeGate.reject(new Error('Could not save'))
await failedReload
assert.deepEqual(navigations, [])
assert.equal(element('#fieldError').textContent, 'Could not save')
writeGate = null

const answer = (timezone) => ({ ok: true, cover: { timezone, locale: 'en-US', lat: 1, lon: 2 } })
lookupGate = Promise.withResolvers()
const pendingIp = select('ipAddress')
const reload = element('#reloadButton').click()
await new Promise(setImmediate)
assert.deepEqual(navigations, [], 'reload must wait for an IP lookup and save')
lookupGate.resolve(answer('Europe/Oslo'))
await Promise.all([pendingIp, reload])
assert.deepEqual(navigations, [7])
assert.equal(stored.timezone, 'Europe/Oslo')
await select('browserDefault')
lookupGate = Promise.withResolvers()
lookupGate.resolve(answer('Asia/Tokyo'))
await select('ipAddress')
assert.equal(stored.timezone, 'Asia/Tokyo', 'choosing Match IP again must perform a fresh lookup')
lookupGate = Promise.withResolvers()
const obsoleteIp = select('ipAddress')
await select('browserDefault')
lookupGate.resolve(answer('Europe/Oslo'))
await obsoleteIp
assert.equal(stored.configuration, 'browserDefault')

navigations.length = 0
lookupGate = Promise.withResolvers()
writeGate = Promise.withResolvers()
const supersededIp = select('ipAddress')
const supersededReload = element('#reloadButton').click()
const citySave = select('berlin')
lookupGate.resolve(answer('Europe/Oslo'))
await Promise.all([supersededIp, supersededReload])
assert.deepEqual(navigations, [], 'a superseded IP lookup must not trigger a reload during the newer save')
const cityReload = element('#reloadButton').click()
typeZone()
writeGate.resolve()
await Promise.all([citySave, cityReload])
assert.deepEqual(navigations, [], 'a new edit must invalidate a pending reload')
await element('#reloadButton').click()
assert.deepEqual(navigations, [7])
assert.equal(stored.timezone, 'Asia/Tokyo')

const before = statusReads
await onChange({ 'protection-9': {} }, 'session')
assert.equal(statusReads, before)
statusGate = Promise.withResolvers()
const slowStatus = onChange({ 'protection-7': {} }, 'session')
const oldStatus = statusGate
statusGate = null
status = { state: 'partial', detail: 'Header rules failed.' }
await onChange({ headerError: {} }, 'session')
oldStatus.resolve({ status: { state: 'applied' } })
await slowStatus
assert.match(element('#modeNote').textContent, /Partial/)
assert.equal(element('#modeNote').title, status.detail)
console.log('ok popup edit cancellation, save ordering, IP refresh and tab status')
