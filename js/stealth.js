// Injected into the MAIN world for active Stealth covers and site-level WebRTC protection.
// Must stay self-contained: chrome.scripting.executeScript serializes this function, and it
// re-serializes itself (by its own name) into the blob workers pages start.
// ponytail: workers started from the site's own files keep the real zone. Wrapping them means a blob,
// and a page whose policy forbids blob workers fails that worker silently (no error to fall back on).
// Third-party scripts, where fingerprinting comes from, can't start file workers anyway: a worker's
// script must come from the page's own site, so they use blob workers, which are covered.
export default function stealth(config) {
  // Cloudflare Turnstile's frame fails the check (and the site's sign-in) when its navigator.language(s)
  // differ from its own blob worker's. That frame's policy blocks reading the worker's script, so the
  // worker can't be covered and already shows Cloudflare the real browser. Patching the frame would hide
  // nothing, so it is left alone. `origin` also matches its about:blank and blob: children.
  if (globalThis.origin === 'https://challenges.cloudflare.com') return
  const marker = Symbol.for('alibi.stealth')
  const key = JSON.stringify([config.configuration, config.timezone, config.locale, config.lat, config.lon, !!config.relay])
  if (globalThis[marker]) return { state: globalThis[marker].key === key ? 'applied' : 'reload-required', early: globalThis[marker].early }
  let { timezone, locale, lat, lon } = config
  // A bad zone or locale would make every Intl call on the page throw; drop it instead.
  try {
    if (timezone) timezone = new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone
  } catch {
    timezone = null
  }
  try {
    if (locale) Intl.getCanonicalLocales(locale)
  } catch {
    locale = null
  }
  // "Match my IP address" while the Mac's own zone is already the exit's (Whereabouts moves it there):
  // leave Date native, so the next VPN switch reaches this page live, the way Chrome passes on any
  // system time zone change. A fixed cover keeps its zone even if the Mac's moves later.
  // Zones compare as the browser names them: a system it calls Asia/Calcutta is on Asia/Kolkata.
  if (config.configuration === 'ipAddress' && timezone && timezone === Intl.DateTimeFormat().resolvedOptions().timeZone) timezone = null
  const located = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
  const covered = !!(timezone || locale || located)
  if (!covered && !config.relay) return // e.g. a site set to its real location
  const cover = { timezone, locale, lat, lon }
  // The cover's locale wherever the browser would use its own: no locales at all, or an empty list,
  // as in toLocaleTimeString([], { hour: '2-digit' }). Anything else passes through, errors and all.
  const orCover = (l) => {
    if (!locale) return l
    if (l === undefined) return locale
    try {
      return typeof l === 'object' && l !== null && Intl.getCanonicalLocales(l).length === 0 ? locale : l
    } catch {
      return l
    }
  }

  // A Proxy alone prints as "function () { [native code] }" (no name), so map each one back to
  // the function it wraps when Function.prototype.toString is asked. Shared by every realm we patch.
  const natives = new WeakMap()
  const disguise = (proxy, orig) => (natives.set(proxy, orig), proxy)
  // The Blob behind each blob: URL a patched world made, so a worker's copy is built from the Blob itself.
  // Reading the URL instead is refused, and reported to the site, wherever connect-src leaves out blob:.
  const blobs = new Map()
  const hook = (obj, name, apply) => {
    obj[name] = disguise(new Proxy(obj[name], { apply }), obj[name])
  }
  const hookGetter = (proto, name, after) => {
    const desc = Object.getOwnPropertyDescriptor(proto, name)
    if (!desc?.get) return
    const get = disguise(new Proxy(desc.get, { apply: (f, self, args) => after(Reflect.apply(f, self, args)) }), desc.get)
    Object.defineProperty(proto, name, { ...desc, get })
  }

  // Patch one JavaScript world: this page, a fresh iframe or popup window, or a worker.
  const patch = (realm) => {
    if (realm[marker]) return
    const { Intl, Date, Object } = realm
    hook(realm.Function.prototype, 'toString', (f, fn, args) => Reflect.apply(f, natives.get(fn) ?? fn, args))

    // Swap an Intl constructor for a Proxy that fills in default arguments.
    const wrapCtor = (name, fill) => {
      const Orig = Intl[name]
      if (!Orig) return
      const proxy = disguise(new Proxy(Orig, {
        construct: (target, args, newTarget) => Reflect.construct(target, fill(args), newTarget),
        // DateTimeFormat / NumberFormat / Collator are also callable without `new`
        apply: (target, _, args) => Reflect.construct(target, fill(args)),
      }), Orig)
      Intl[name] = proxy
      Object.defineProperty(Orig.prototype, 'constructor', { value: proxy, writable: true, configurable: true })
    }

    if (locale) {
      for (const name of ['Collator', 'NumberFormat', 'PluralRules', 'RelativeTimeFormat', 'ListFormat', 'DisplayNames', 'DurationFormat', 'Segmenter']) {
        wrapCtor(name, ([l, ...rest]) => [orCover(l), ...rest])
      }
      hook(realm.Number.prototype, 'toLocaleString', (f, n, [l, o]) => Reflect.apply(f, n, [orCover(l), o]))
      hook(realm.BigInt.prototype, 'toLocaleString', (f, n, [l, o]) => Reflect.apply(f, n, [orCover(l), o]))
      hook(realm.String.prototype, 'localeCompare', (f, s, [that, l, o]) => Reflect.apply(f, s, [that, orCover(l), o]))
    }

    if (locale) {
      // Same list as the Accept-Language header policies.js sets: 'ja-JP' -> ['ja-JP', 'ja'].
      const languages = realm.Object.freeze(realm.Array.from(new Set([locale, locale.split('-')[0]])))
      for (const proto of [realm.Navigator?.prototype, realm.WorkerNavigator?.prototype]) {
        if (!proto) continue
        hookGetter(proto, 'language', () => locale)
        hookGetter(proto, 'languages', () => languages)
      }
    }

    if (timezone || locale) {
      // With no zone to fill in, options pass through: the browser then reuses its own formatter, and drops
      // it when the system's zone changes, which a page on "Match my IP address" has to follow.
      const withDefaults = ([l, o]) => [orCover(l), timezone ? { ...o, timeZone: o?.timeZone ?? timezone } : o]
      const { DateTimeFormat } = Intl
      const { getTime } = Date.prototype
      wrapCtor('DateTimeFormat', withDefaults)
      // Any options at all, even just the zone, make the browser build a formatter for every call, some 50
      // times slower. So a call without options keeps one, spelling out the fields the browser defaults to.
      const date = { year: 'numeric', month: 'numeric', day: 'numeric' }
      const time = { hour: 'numeric', minute: 'numeric', second: 'numeric' }
      for (const [name, fields] of [['toLocaleString', { ...date, ...time }], ['toLocaleDateString', date], ['toLocaleTimeString', time]]) {
        let last, format
        hook(Date.prototype, name, (f, d, args) => {
          const [l, o] = withDefaults(args)
          if (timezone && args[1] === undefined && (l === undefined || typeof l === 'string')) {
            let t = NaN
            try { t = getTime.call(d) } catch {} // not a Date: the browser's own error, below
            if (!Number.isNaN(t)) {
              if (!format || l !== last) {
                format = new DateTimeFormat(l, { ...fields, timeZone: timezone }).format
                last = l
              }
              return format(t)
            }
          }
          return Reflect.apply(f, d, [l, o])
        })
      }
    }

    if (timezone) {
      const now = realm.Temporal?.Now
      if (now) {
        if (typeof now.timeZoneId === 'function') hook(now, 'timeZoneId', () => timezone)
        for (const name of ['zonedDateTimeISO', 'plainDateTimeISO', 'plainDateISO', 'plainTimeISO']) {
          if (typeof now[name] !== 'function') continue
          hook(now, name, (f, self, args) => {
            if (args[0] === undefined) args[0] = timezone
            return Reflect.apply(f, self, args)
          })
        }
      }

      const OrigDate = Date
      const DP = Date.prototype
      const getTime = DP.getTime
      const setTime = DP.setTime
      const DateTimeFormat = Intl.DateTimeFormat
      let offsets, longName
      // The stretches between clock changes seen so far, so dates in any order look each one up once.
      // ponytail: linear scan, emptied at 256 stretches (over a century of summer time); sort if that's ever slow.
      const spans = []
      let span = { start: Infinity, end: -Infinity }
      const offsetAt = (t) => {
        if (!Number.isFinite(t) || Math.abs(t) > 8.64e15) return NaN
        if (t >= span.start && t < span.end) return span.offset
        const seen = spans.find(({ start, end }) => t >= start && t < end)
        if (seen) return (span = seen).offset
        if (realm.Temporal?.ZonedDateTime?.prototype.getTimeZoneTransition) {
          const at = (ms) => realm.Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timezone)
          const zoned = at(t)
          span = {
            // 'previous' is strictly before, so ask from 1ms on: a change at t itself starts this stretch.
            start: at(Math.min(t + 1, 8.64e15)).getTimeZoneTransition('previous')?.epochMilliseconds ?? -Infinity,
            end: zoned.getTimeZoneTransition('next')?.epochMilliseconds ?? Infinity,
            offset: zoned.offsetNanoseconds === 0 ? 0 : -zoned.offsetNanoseconds / 1e6,
          }
          if (spans.length === 256) spans.length = 0
          spans.push(span)
        } else {
          offsets ??= new DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', timeZoneName: 'longOffset' })
          const match = offsets.format(t).match(/GMT([+-])(\d+):(\d+)(?::(\d+))?$/)
          const offset = match ? (match[1] === '+' ? -1 : 1) * ((+match[2] * 60 + +match[3]) * 60 + +(match[4] || 0)) * 1000 : 0
          span = { start: t, end: t + 1, offset }
        }
        return span.offset
      }
      const toLocal = (t) => t - offsetAt(t)
      // Date chooses the earlier instant in an overlap and advances by the gap for a missing time.
      const fromLocal = (l) => {
        const first = l + offsetAt(Math.max(-8.64e15, l - 2 * 86400000))
        const other = l + offsetAt(first)
        return first === other || toLocal(other) !== l ? first : other
      }
      const shifted = (d) => new OrigDate(toLocal(getTime.call(d)))
      const realOffset = DP.getTimezoneOffset
      const realParse = OrigDate.parse

      // Only getters share this scratch date. Setter arguments can run other date operations during conversion.
      const local = new OrigDate(NaN)
      let lastTime
      const readLocal = (d, getter) => {
        const t = getTime.call(d)
        if (t !== lastTime) {
          setTime.call(local, toLocal(t))
          lastTime = t
        }
        return getter.call(local)
      }
      for (const name of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
        const utcGetter = DP[`getUTC${name}`]
        hook(DP, `get${name}`, (_, d) => readLocal(d, utcGetter))
      }
      const utcYear = DP.getUTCFullYear
      hook(DP, 'getYear', (_, d) => readLocal(d, utcYear) - 1900)
      hook(DP, 'getTimezoneOffset', (_, d) => Math.trunc(offsetAt(getTime.call(d)) / 60000) + 0)

      // Local-time setters: edit the shifted copy with the UTC setter, then map back.
      for (const name of ['FullYear', 'Month', 'Date', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
        const utcSetter = DP[`setUTC${name}`]
        hook(DP, `set${name}`, (_, d, args) => {
          const s = shifted(d)
          // per spec, setFullYear on an invalid date starts from local +0
          if (name === 'FullYear' && Number.isNaN(getTime.call(s))) s.setTime(0)
          Reflect.apply(utcSetter, s, args)
          return setTime.call(d, fromLocal(getTime.call(s)))
        })
      }

      const pad = (n, w = 2) => String(n).padStart(w, '0')
      const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      const dateString = (s) => {
        const y = s.getUTCFullYear()
        return `${DAYS[s.getUTCDay()]} ${MONTHS[s.getUTCMonth()]} ${pad(s.getUTCDate())} ${y < 0 ? '-' : ''}${pad(Math.abs(y), 4)}`
      }
      const timeString = (d, includeDate = false) => {
        const s = shifted(d)
        const off = -Math.trunc(offsetAt(getTime.call(d)) / 60000)
        longName ??= new DateTimeFormat(undefined, { timeZone: timezone, timeZoneName: 'long' })
        const name = longName.formatToParts(d).find((p) => p.type === 'timeZoneName')?.value
        const gmt = `GMT${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`
        const time = `${pad(s.getUTCHours())}:${pad(s.getUTCMinutes())}:${pad(s.getUTCSeconds())} ${gmt} (${name})`
        return includeDate ? `${dateString(s)} ${time}` : time
      }
      const valid = (d) => !Number.isNaN(getTime.call(d))
      hook(DP, 'toDateString', (f, d) => (valid(d) ? dateString(shifted(d)) : Reflect.apply(f, d, [])))
      hook(DP, 'toTimeString', (f, d) => (valid(d) ? timeString(d) : Reflect.apply(f, d, [])))
      hook(DP, 'toString', (f, d) => (valid(d) ? timeString(d, true) : Reflect.apply(f, d, [])))

      // Strings without an explicit zone were parsed as real-local time; re-anchor them to the target zone.
      // ponytail: regex heuristic; misreads oddities like "2024-1-10" (V8 parses that as local, regex says zoned).
      const zoned = /(?:z|[+-]\d\d(?::?\d\d)?|\b(?:ut|utc|gmt|[ecmp][sd]t))\s*(?:\(.*\))?\s*$/i
      const dateOnlyISO = /^[+-]?\d{4,6}(?:-\d\d(?:-\d\d)?)?$/
      const parse = (str) => {
        str = String(str).trim()
        if (/^[+-]?(?:\d{4}|\d{6})-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/i.test(str)) return fromLocal(realParse(str + 'Z'))
        const t = realParse(str)
        if (Number.isNaN(t) || zoned.test(str) || dateOnlyISO.test(str)) return t
        return fromLocal(t - Reflect.apply(realOffset, new OrigDate(t), []) * 60000)
      }
      hook(OrigDate, 'parse', (_, __, [str]) => parse(str))

      const FakeDate = disguise(new Proxy(OrigDate, {
        apply: () => new FakeDate().toString(),
        construct: (target, args, newTarget) => {
          if (args.length === 1 && typeof args[0] === 'string') args = [parse(args[0])]
          else if (args.length >= 2) args = [fromLocal(OrigDate.UTC(...args))]
          return Reflect.construct(target, args, newTarget)
        },
      }), OrigDate)
      Object.defineProperty(DP, 'constructor', { value: FakeDate, writable: true, configurable: true })
      realm.Date = FakeDate
    }

    if (located && realm.Geolocation) {
      const coords = {
        latitude: lat, longitude: lon, accuracy: 20,
        altitude: null, altitudeAccuracy: null, heading: null, speed: null,
      }
      // The real request still runs, so the permission prompt behaves normally;
      // the page only ever sees the spoofed coordinates.
      const spoofPosition = ({ timestamp }) => {
        const position = { timestamp, coords: { ...coords, toJSON: () => ({ ...coords }) } }
        position.toJSON = () => ({ timestamp, coords: { ...coords } })
        return position
      }
      for (const name of ['getCurrentPosition', 'watchPosition']) {
        hook(realm.Geolocation.prototype, name, (f, geo, [success, ...rest]) =>
          Reflect.apply(f, geo, [typeof success === 'function' ? (pos) => success(spoofPosition(pos)) : success, ...rest])
        )
      }
    }

    // A site's own WebRTC seal, while Chrome's browser-wide one is off (policies.js). Relay candidates
    // only, through TCP or TLS relays, so neither the page nor its relay sees an address that went around
    // a proxy over UDP. As with Chrome's seal, a site with no TCP relay can't connect a call.
    // ponytail: frames[n] reaches a fresh world unsealed, as below; only Chrome's seal can't be got around.
    if (config.relay && realm.RTCPeerConnection) {
      const overTcp = (urls) => [urls].flat().filter((url) => /^turns:[^?]*(\?transport=tcp)?$|^turn:[^?]*\?transport=tcp$/i.test(url))
      const relay = (configuration) => ({
        ...configuration,
        iceTransportPolicy: 'relay',
        // `url` is the old name for `urls`; a server given only by it is dropped.
        iceServers: [...(configuration?.iceServers ?? [])]
          .map(({ url, ...server }) => ({ ...server, urls: overTcp(server.urls) }))
          .filter((server) => server.urls.length),
      })
      const Orig = realm.RTCPeerConnection
      const proxy = disguise(new Proxy(Orig, {
        construct: (target, [configuration, ...rest], newTarget) => Reflect.construct(target, [relay(configuration), ...rest], newTarget),
      }), Orig)
      if (realm.webkitRTCPeerConnection === Orig) realm.webkitRTCPeerConnection = proxy
      realm.RTCPeerConnection = proxy
      Object.defineProperty(Orig.prototype, 'constructor', { value: proxy, writable: true, configurable: true })
      hook(Orig.prototype, 'setConfiguration', (f, pc, [configuration, ...rest]) => Reflect.apply(f, pc, [relay(configuration), ...rest]))
    }

    // A same-origin iframe or popup starts as a fresh world with untouched Intl and Date. Patch it
    // the moment the page first reaches it. Cross-origin ones throw here and get their own injection.
    // ponytail: frames[n] / window[n] reach a fresh world without these getters; hook DOM insertion if that matters.
    const adopt = (child) => {
      try {
        if (child && child !== realm && !natives.has(child.Function.prototype.toString)) patch(child)
      } catch {}
      return child
    }
    if (realm.HTMLIFrameElement) {
      hookGetter(realm.HTMLIFrameElement.prototype, 'contentWindow', adopt)
      hookGetter(realm.HTMLIFrameElement.prototype, 'contentDocument', (doc) => (adopt(doc?.defaultView), doc))
    }
    if (typeof realm.open === 'function') hook(realm, 'open', (f, self, args) => adopt(Reflect.apply(f, self, args)))

    // Blob workers start from a copy of their script with this same function in front. The copy is
    // made now because pages often revoke the URL right away, and blob workers resolve nothing
    // relative to themselves, so the move changes nothing. One URL always maps to one copy, so a
    // SharedWorker started twice in a page is still one worker.
    // ponytail: a module worker's own imports evaluate before its body, so they run unpatched.
    // Workers have no WebRTC, so a seal alone leaves them be.
    const copies = new Map()
    const createURL = realm.URL?.createObjectURL
    if (covered && createURL) {
      hook(realm.URL, 'createObjectURL', (f, self, args) => {
        const url = Reflect.apply(f, self, args)
        if (args[0] instanceof realm.Blob) blobs.set(url, args[0])
        return url
      })
    }
    if (covered && realm.URL?.revokeObjectURL) {
      hook(realm.URL, 'revokeObjectURL', (f, self, [value]) => {
        const url = String(value)
        blobs.delete(url)
        const copy = copies.get(url)
        if (copy) {
          Reflect.apply(f, self, [copy])
          copies.delete(url)
        }
        return Reflect.apply(f, self, [url])
      })
    }
    for (const name of covered ? ['Worker', 'SharedWorker'] : []) {
      const Orig = realm[name]
      if (!Orig) continue
      realm[name] = disguise(new Proxy(Orig, {
        construct: (target, args, newTarget) => {
          const url = String(args[0])
          // A site on Trusted Types (Google Meet) hands over a TrustedScriptURL and would refuse the copy's
          // plain URL in its place, reporting the attempt to the site, so its worker starts as it is.
          // ponytail: those workers keep the real zone in Stealth; a Trusted Types policy of Alibi's own could
          // cover them where the site allows one. Deep covers them already.
          if (!url.startsWith('blob:') || realm.trustedTypes?.isScriptURL(args[0])) return Reflect.construct(target, args, newTarget)
          try {
            let copy = copies.get(url)
            if (!copy) {
              const blob = blobs.get(url)
              let parts
              if (blob) {
                // ponytail: the script stays unread, so a "use strict" at its top no longer applies. Code written
                // strict nearly always runs the same; noting a leading one in Blob's constructor would restore it.
                parts = [`(${stealth})(${JSON.stringify(cover)});\n`, blob]
              } else {
                // A URL made before Alibi arrived, or in a world it didn't patch: read the script. A site whose
                // Permissions-Policy turns off synchronous requests (Cloudflare's dashboard) would refuse the
                // read and report it, so its worker starts as it is.
                if (realm.document?.featurePolicy?.allowsFeature('sync-xhr') === false) return Reflect.construct(target, args, newTarget)
                const xhr = new realm.XMLHttpRequest()
                xhr.open('GET', url, false)
                xhr.send()
                const source = xhr.responseText
                const strict = source.match(/^\s*(['"])use strict\1;?/)?.[0] ?? '' // must stay first
                parts = [`${strict}\n(${stealth})(${JSON.stringify(cover)});\n${source.slice(strict.length)}`]
              }
              copy = Reflect.apply(createURL, realm.URL, [new realm.Blob(parts, { type: 'text/javascript' })])
              copies.set(url, copy)
            }
            return Reflect.construct(target, [copy, ...args.slice(1)], newTarget)
          } catch {
            return Reflect.construct(target, args, newTarget) // e.g. a policy that blocks reading blob URLs
          }
        },
      }), Orig)
    }
    Object.defineProperty(realm, marker, { value: { key, early: !!config.documentStart } })
  }

  patch(globalThis)
  return { state: 'applied', early: !!config.documentStart }
}
