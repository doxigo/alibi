// Differential check: Date/Intl in a process spoofed to ZONE must match a process really running in ZONE.
// Run: node test/stealth.test.mjs
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const PROBE = `
const out = []
const stamps = [1600000000000, 1711846800000, 1730595600000, 1704067200123, Date.UTC(2024, 2, 31, 0, 59)]
for (const t of stamps) {
  const d = new Date(t)
  out.push(d.toString(), d.getTimezoneOffset(), d.getHours(), d.getDate(), d.getDay(), d.toLocaleString('en-US'))
}
for (const fields of [[2024,2,10,2,30],[2024,10,3,1,30],[2024,3,7,1,45],[2024,9,6,2,15],[2011,11,30,12]]) out.push(new Date(...fields).getTime())
out.push(Date.parse('2024-03-10T02:30'), new Date('2024-11-03T01:30').getTime())
out.push(Intl.DateTimeFormat().resolvedOptions().timeZone)
out.push(new Date(2024, 2, 31, 2, 30).getTime(), new Date(2024, 9, 27, 12).getTime(), new Date(99, 0).getTime())
out.push(new Date('2024-06-01T10:00').getTime(), new Date('2024-06-01').getTime(), Date.parse('Jun 1 2024 10:00'))
out.push(new Date('2024-06-01T10:00Z').getTime(), Date.parse('Sat, 01 Jun 2024 10:00:00 GMT'))
const s = new Date(1717236000000); s.setHours(23, 15); s.setDate(31); out.push(s.getTime())
const changing = new Date(0)
for (const transition of [Date.UTC(2024, 2, 10, 7), Date.UTC(2024, 10, 3, 6), Date.UTC(2024, 2, 31, 1)]) {
  for (const t of [transition - 1, transition, transition - 1, NaN, transition + 1]) {
    changing.setTime(t)
    out.push(changing.getHours(), changing.getMinutes(), changing.getSeconds(), changing.getMilliseconds(),
      changing.getYear(), changing.getFullYear(), changing.getMonth(), changing.toDateString(), changing.toTimeString())
  }
}
changing.setHours({ valueOf() { new Date(0).getHours(); return 7 } })
out.push(changing.getTime(), changing.getHours())
const y = new Date(NaN); y.setFullYear(2020); out.push(y.getTime())
out.push(String(new Date(NaN)), typeof Date(), new Date(5) instanceof Date, Date.prototype.constructor === Date)
console.log(JSON.stringify(out))
`
const run = (tz, spoof) =>
  JSON.parse(execFileSync('node', ['--no-warnings', '--input-type=module', '-e',
    spoof
      ? `import spoof from ${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)}; spoof({ timezone: ${JSON.stringify(spoof)} });${PROBE}`
      : PROBE,
  ], { env: { ...process.env, TZ: tz, LANG: 'en_US.UTF-8' } }).toString())

for (const zone of ['America/New_York', 'Pacific/Apia', 'Europe/Berlin', 'Asia/Kolkata', 'America/Sao_Paulo', 'Australia/Lord_Howe']) {
  assert.deepEqual(run('America/New_York', zone), run(zone), zone)
  console.log('ok', zone)
}

execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  import stealth from ${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)}
  let allocations = 0
  globalThis.Date = new Proxy(Date, { construct(target, args, newTarget) {
    allocations++
    return Reflect.construct(target, args, newTarget)
  } })
  const methods = ['zonedDateTimeISO', 'plainDateTimeISO', 'plainDateISO', 'plainTimeISO']
  globalThis.Temporal = { Now: {
    timeZoneId: () => 'UTC', instant: () => 1,
    ...Object.fromEntries(methods.map(name => [name, (zone = 'UTC') => zone])),
  } }
  const instant = Temporal.Now.instant
  stealth({ timezone: 'Asia/Tokyo' })
  assert.equal(Temporal.Now.timeZoneId(), 'Asia/Tokyo')
  assert.equal(Temporal.Now.instant, instant)
  for (const name of methods) {
    assert.equal(Temporal.Now[name](), 'Asia/Tokyo')
    assert.equal(Temporal.Now[name](undefined), 'Asia/Tokyo')
    for (const explicit of ['UTC', null, { timeZoneId: 'Europe/Oslo' }]) {
      assert.equal(Temporal.Now[name](explicit), explicit)
    }
  }
  const d = new Date(0)
  const before = allocations
  for (let hour = 0; hour < 24; hour++) {
    d.setTime(hour * 3600000)
    assert.equal(d.getHours(), (hour + 9) % 24)
    assert.equal(d.getMinutes(), 0)
  }
  assert.equal(allocations, before, 'local getters should reuse their private Date')
`], { stdio: 'inherit' })
console.log('ok Temporal defaults and local getter allocations')

if (globalThis.Temporal?.Now?.timeZoneId) {
  execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import stealth from ${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)}
    stealth({ timezone: 'Europe/Oslo' })
    assert.equal(Temporal.Now.timeZoneId(), 'Europe/Oslo')
    assert.equal(Temporal.Now.zonedDateTimeISO().timeZoneId, 'Europe/Oslo')
    assert.equal(Temporal.Now.zonedDateTimeISO('UTC').timeZoneId, 'UTC')
    assert.throws(() => Temporal.Now.plainDateISO(null), TypeError)
  `], { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } })
  console.log('ok native Temporal')
}

// Calls without options share one formatter per locale: building one for every call is some 50 times slower.
// With no zone in the cover, they still follow the system when its zone changes.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  import stealth from ${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)}
  let built = 0
  Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, { construct(target, args) { built++; return new target(...args) } })
  stealth({ timezone: 'Asia/Tokyo' })
  built = 0
  for (let hour = 0; hour < 24; hour++) assert.equal(new Date(hour * 3600000).toLocaleTimeString('en-GB'), String((hour + 9) % 24).padStart(2, '0') + ':00:00')
  assert.equal(built, 1)
  assert.equal(new Date(0).toLocaleDateString('de-DE'), '1.1.1970')
  assert.equal(new Date(NaN).toLocaleString(), 'Invalid Date')
  assert.throws(() => Date.prototype.toLocaleString.call({}), TypeError)
`], { stdio: 'inherit' })
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  import stealth from ${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)}
  stealth({ locale: 'en-GB' })
  assert.equal(new Date(0).toLocaleTimeString(), '00:00:00')
  process.env.TZ = 'Asia/Tokyo'
  assert.equal(new Date(0).toLocaleTimeString(), '09:00:00')
`], { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } })
console.log('ok reused formatters')

// Locale defaults + geolocation shape, in one spoofed process.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  globalThis.Geolocation = class { getCurrentPosition(ok) { ok({ timestamp: 1, coords: { latitude: 9, longitude: 9 } }) } watchPosition() {} }
  import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)}).then(({ default: s }) => {
    s({ locale: 'de-DE', lat: 52.52, lon: 13.4 })
    assert.equal((1234.5).toLocaleString(), '1.234,5')
    assert.equal(new Intl.NumberFormat().resolvedOptions().locale, 'de-DE')
    assert.equal(Intl.DateTimeFormat().resolvedOptions().locale, 'de-DE')
    assert.equal(navigator.language, 'de-DE')
    assert.deepEqual([...navigator.languages], ['de-DE', 'de'])
    assert.equal(new Date(0).toLocaleDateString(undefined, { timeZone: 'UTC' }), '1.1.1970')
    // An empty list means the default locale too; a bad argument still throws, as in a real browser.
    assert.equal((1234.5).toLocaleString([]), '1.234,5')
    assert.equal(new Intl.NumberFormat([]).resolvedOptions().locale, 'de-DE')
    assert.equal(new Date(0).toLocaleTimeString([], { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' }), '00:00')
    assert.equal((1234.5).toLocaleString(['en-US']), '1,234.5')
    assert.throws(() => new Intl.NumberFormat(null), TypeError)
    assert.equal(Function.prototype.toString.call(Intl.NumberFormat), 'function NumberFormat() { [native code] }')
    assert.equal(String(Number.prototype.toLocaleString), 'function toLocaleString() { [native code] }')
    assert.equal(Function.prototype.toString.call(Function.prototype.toString), 'function toString() { [native code] }')
    new Geolocation().getCurrentPosition((p) => {
      assert.equal(p.coords.latitude, 52.52)
      assert.deepEqual(JSON.parse(JSON.stringify(p)).coords.longitude, 13.4)
    })
  })
`], { stdio: 'inherit' })
console.log('ok locale + geolocation')

// An IP cover on the Mac's own zone leaves Date native, so a system zone change still reaches the page.
// A fixed cover on the same zone still patches, so it holds if the Mac's zone moves later.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  const native = Date
  const nowZone = globalThis.Temporal?.Now?.timeZoneId
  s({ configuration: 'ipAddress', timezone: 'Europe/Oslo', locale: 'nb-NO' })
  assert.equal(Date, native)
  assert.equal(globalThis.Temporal?.Now?.timeZoneId, nowZone)
  assert.equal(navigator.language, 'nb-NO')
  assert.equal(s({ configuration: 'oslo', timezone: 'Europe/Oslo' }).state, 'reload-required')
  assert.equal(Date, native, 'changing an already patched realm requires a reload')
`], { stdio: 'inherit', env: { ...process.env, TZ: 'Europe/Oslo' } })
console.log('ok IP cover leaves a matching zone live')

// The system names its zone the way the browser does: on Asia/Kolkata it says Asia/Calcutta. An IP
// cover on Asia/Kolkata (GeoJS's name) still counts as matching.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, 'Asia/Calcutta')
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  const native = Date
  s({ configuration: 'ipAddress', timezone: 'Asia/Kolkata' })
  assert.equal(Date, native)
`], { stdio: 'inherit', env: { ...process.env, TZ: 'Asia/Kolkata' } })
console.log('ok zone names compare as the browser names them')

// Turnstile's frame keeps the real browser: it checks its language against a worker Alibi can't cover.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  globalThis.origin = 'https://challenges.cloudflare.com'
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  const native = [Date, Intl.NumberFormat, Object.getOwnPropertyDescriptor(Navigator.prototype, 'language').get]
  s({ timezone: 'Asia/Tokyo', locale: 'ja-JP' })
  assert.deepEqual([Date, Intl.NumberFormat, Object.getOwnPropertyDescriptor(Navigator.prototype, 'language').get], native)
`], { stdio: 'inherit' })
console.log('ok Turnstile frame left alone')

// A site on Trusted Types (Google Meet) hands Worker a TrustedScriptURL and refuses a plain URL in its
// place, reporting it to the site. Its blob worker starts as it is, with no violation. A plain blob URL
// still starts a covered copy.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  class TrustedScriptURL { constructor(url) { this.url = url } toString() { return this.url } }
  const violations = []
  globalThis.trustedTypes = { isScriptURL: (value) => value instanceof TrustedScriptURL }
  globalThis.XMLHttpRequest = class { open() {} send() { this.responseText = 'postMessage(1)' } }
  globalThis.Worker = class {
    constructor(url) {
      if (globalThis.enforced && !trustedTypes.isScriptURL(url)) throw new TypeError(violations.push(String(url)) && 'blocked')
      this.url = url
    }
  }
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  s({ timezone: 'Asia/Tokyo' })
  globalThis.enforced = true
  const trusted = new TrustedScriptURL('blob:https://meet.google.com/73844e0c')
  assert.equal(new Worker(trusted).url, trusted)
  assert.deepEqual(violations, [])
  globalThis.enforced = false
  const copy = new Worker('blob:https://example.com/1').url
  assert.ok(copy.startsWith('blob:') && copy !== 'blob:https://example.com/1')
`], { stdio: 'inherit' })
console.log('ok Trusted Types workers start as they are')

// A site whose Permissions-Policy turns off synchronous requests (Cloudflare's dashboard) refuses the
// read of a blob worker's script and reports it to the site. Its worker starts as it is, unread.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  const reads = []
  globalThis.document = { featurePolicy: { allowsFeature: (feature) => feature !== 'sync-xhr' } }
  globalThis.XMLHttpRequest = class { open(method, url) { reads.push(url) } send() { throw new Error('blocked') } }
  globalThis.Worker = class { constructor(url) { this.url = url } }
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  s({ timezone: 'Asia/Tokyo' })
  assert.equal(new Worker('blob:https://dash.cloudflare.com/1').url, 'blob:https://dash.cloudflare.com/1')
  assert.deepEqual(reads, [])
`], { stdio: 'inherit' })
console.log('ok workers start as they are where synchronous requests are off')

// A site whose connect-src leaves out blob: refuses any read of a blob URL and reports it to the site, and
// so does one with synchronous requests off. A blob URL the page made is never read: its worker's copy
// is built from the Blob, cover first, and goes when the page revokes the URL.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  import { resolveObjectURL } from 'node:buffer'
  const reads = []
  globalThis.document = { featurePolicy: { allowsFeature: (feature) => feature !== 'sync-xhr' } }
  globalThis.XMLHttpRequest = class { open(method, url) { reads.push(url) } send() { throw new Error('blocked') } }
  globalThis.Worker = class { constructor(url) { this.url = url } }
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  s({ timezone: 'Asia/Tokyo' })
  const url = URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' }))
  const copy = new Worker(url).url
  assert.notEqual(copy, url)
  assert.equal(new Worker(url).url, copy)
  const source = await resolveObjectURL(copy).text()
  assert.ok(source.startsWith('(function stealth(') && source.endsWith(');\\npostMessage(1)'), source.slice(-40))
  assert.deepEqual(reads, [])
  URL.revokeObjectURL(url)
  assert.equal(resolveObjectURL(copy), undefined)
`], { stdio: 'inherit' })
console.log('ok blob workers the page made are covered unread')

// A fixed cover keeps faking its zone even with the system on it, and whatever a companion says it
// holds: if the system's zone moves later (another browser, the companion quitting), open tabs don't follow.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  const native = Date
  s({ configuration: 'tokyo', timezone: 'Asia/Tokyo', locale: 'ja-JP', systemZone: 'Asia/Tokyo' })
  assert.notEqual(Date, native)
`], { stdio: 'inherit', env: { ...process.env, TZ: 'Asia/Tokyo' } })
console.log('ok a fixed cover keeps its zone on the system')

// A site's own WebRTC seal: relay candidates only, through TCP or TLS relays, by either constructor and
// setConfiguration. A seal alone touches no zone and copies no worker.
execFileSync('node', ['--no-warnings', '--input-type=module', '-e', `
  import assert from 'node:assert/strict'
  globalThis.RTCPeerConnection = class { constructor(c) { this.c = c } setConfiguration(c) { this.c = c } }
  globalThis.webkitRTCPeerConnection = RTCPeerConnection
  globalThis.Worker = class {}
  const native = [Date, Worker]
  const { default: s } = await import(${JSON.stringify(new URL('../js/stealth.js', import.meta.url).href)})
  s({ relay: true })
  assert.deepEqual([Date, Worker], native)
  assert.equal(webkitRTCPeerConnection, RTCPeerConnection)
  const pc = new webkitRTCPeerConnection({ iceServers: [
    { urls: ['stun:stun.example:19302', 'turn:t.example:3478?transport=tcp', 'turn:t.example:3478', 'turns:t.example:443?transport=udp'], username: 'u', credential: 'p' },
    { urls: 'TURNS:t.example:443' }, { urls: 'stun:s.example' }, { url: 'turn:old.example?transport=tcp' },
  ] })
  assert.deepEqual(pc.c, { iceTransportPolicy: 'relay', iceServers: [
    { urls: ['turn:t.example:3478?transport=tcp'], username: 'u', credential: 'p' }, { urls: ['TURNS:t.example:443'] },
  ] })
  assert.ok(pc instanceof RTCPeerConnection && pc.constructor === RTCPeerConnection)
  assert.deepEqual(new RTCPeerConnection().c, { iceTransportPolicy: 'relay', iceServers: [] })
  pc.setConfiguration({ iceTransportPolicy: 'all', iceServers: [{ urls: 'turn:t.example' }] })
  assert.deepEqual(pc.c, { iceTransportPolicy: 'relay', iceServers: [] })
  assert.equal(String(RTCPeerConnection), 'class { constructor(c) { this.c = c } setConfiguration(c) { this.c = c } }')
`], { stdio: 'inherit' })
console.log('ok a site seals WebRTC in its pages')

// "Match my IP address" covers move with the connection; every other cover stays put.
globalThis.chrome = { runtime: { getManifest: () => ({ permissions: [] }) } }
const { checkedCover, coverFor, followIp, followsIp, holdsPlace, pageCover, sameZone, systemCover } = await import('../js/sites.js')
const stockholm = { timezone: 'Europe/Stockholm', locale: 'sv-SE', lat: 59.33, lon: 18.07 }
const oslo = { configuration: 'ipAddress', timezone: 'Europe/Oslo', locale: 'nb-NO', lat: 59.91, lon: 10.75 }
const tokyo = { configuration: 'tokyo', timezone: 'Asia/Tokyo', locale: 'ja-JP' }
const stored = { ...oslo, useDebuggerApi: false, sites: { 'a.com': oslo, 'b.com': tokyo } }
assert.deepEqual(followIp(stored, stockholm), { ...stockholm, sites: { 'a.com': { ...oslo, ...stockholm }, 'b.com': tokyo } })
assert.deepEqual(followIp({ ...stored, ...stockholm, sites: { 'b.com': tokyo } }, stockholm), {})
assert.deepEqual(followIp({ ...tokyo, sites: { 'a.com': oslo } }, stockholm), { sites: { 'a.com': { ...oslo, ...stockholm } } })
assert.equal(followsIp({ ...tokyo, sites: { 'b.com': tokyo } }), false)
assert.equal(followsIp({ sites: { 'a.com': oslo } }), true)
assert.throws(() => checkedCover({ timezone: 'Europe/Stockholm', locale: 'sv-SE' }), /coordinates/)
assert.throws(() => checkedCover({ timezone: 'Mars/Olympus', locale: 'sv-SE' }))
assert.throws(() => checkedCover({ locale: 'sv-SE' }))
console.log('ok match my IP')

assert.ok(sameZone('Asia/Kolkata', 'Asia/Calcutta') && sameZone('Europe/Kyiv', 'Europe/Kiev') && !sameZone('America/Detroit', 'America/New_York'))
assert.ok(!sameZone(null, 'Asia/Tokyo') && !sameZone('Mars/Olympus', 'Mars/Olympus'))
console.log('ok zones match by name')

// What the All sites cover asks of the system's clock: only a place holds it anywhere.
assert.deepEqual(systemCover({ configuration: 'tokyo', timezone: 'Asia/Tokyo', locale: 'ja-JP', lat: 35.7 }), { configuration: 'tokyo', timezone: 'Asia/Tokyo', locale: 'ja-JP' })
assert.deepEqual(systemCover({ configuration: 'ipAddress', timezone: 'Asia/Dushanbe', locale: 'tg-TJ' }), { configuration: 'ipAddress', timezone: 'Asia/Dushanbe', locale: 'tg-TJ' })
assert.deepEqual(systemCover({ configuration: 'browserDefault', timezone: 'Asia/Tokyo', locale: 'ja-JP' }), { configuration: 'browserDefault', timezone: null, locale: null })
assert.deepEqual(systemCover({}), { configuration: 'browserDefault', timezone: null, locale: null })
assert.deepEqual(systemCover({ configuration: 'custom', locale: 'de-DE' }), { configuration: 'custom', timezone: null, locale: 'de-DE' })
assert.ok(holdsPlace(tokyo) && holdsPlace({ configuration: 'custom', timezone: 'Etc/GMT-1' }))
assert.ok(!holdsPlace(oslo) && !holdsPlace({ configuration: 'browserDefault', timezone: 'Asia/Tokyo' }) && !holdsPlace({}))
assert.ok(!holdsPlace({ configuration: 'custom', locale: 'de-DE' }) && !holdsPlace({ ...stockholm, configuration: 'ipAddress' }))
assert.ok(!holdsPlace({ configuration: 'browserDefault', sites: { 'b.com': tokyo } }), 'a per-site place stays in the browser')
console.log('ok only a place for all sites holds the system')

// Each site has its own mode (a rule from before keeps All sites'), and pages are given what they run
// themselves: the cover in Stealth, and a seal of the site's own while Chrome's is off.
const modes = { ...tokyo, useDebuggerApi: true, sites: { 'old.com': oslo, 'a.com': { ...oslo, useDebuggerApi: false }, 'b.com': { ...tokyo, useDebuggerApi: true, sealWebRtc: true }, 'off.b.com': { useDebuggerApi: false, sealWebRtc: true } } }
assert.equal(coverFor('old.com', modes).useDebuggerApi, true)
assert.equal(coverFor('a.com', modes).useDebuggerApi, false)
assert.equal(pageCover(modes, 'x.com'), null, 'a Deep site with no seal gets nothing in the page')
assert.deepEqual(pageCover(modes, 'shop.a.com'), { configuration: 'ipAddress', timezone: 'Europe/Oslo', locale: 'nb-NO', lat: 59.91, lon: 10.75 })
assert.deepEqual(pageCover(modes, 'b.com'), { relay: true }, 'a Deep site gets only its seal')
assert.ok(pageCover(modes, 'off.b.com').relay && !pageCover(modes, 'off.b.com').timezone, 'a Stealth site off its cover still gets its seal')
assert.equal(pageCover({ ...modes, sealWebRtc: true }, 'b.com', true), null, "Chrome's seal already holds")
assert.equal(pageCover({ sites: { 'a.com': { configuration: 'browserDefault' } } }, 'a.com'), null)
console.log('ok each site has its own mode and seal')

assert.deepEqual(pageCover({ ...modes, sealWebRtc: true }, 'b.com', false), { relay: true }, 'blocked global seal keeps the site relay')
