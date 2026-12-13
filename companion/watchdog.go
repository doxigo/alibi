package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// settings is what the tray lets you choose. Saved as settings.json in the companion's folder.
type settings struct {
	Sync bool `json:"timezoneSync"` // keep Windows on the VPN's time zone while one is up; off by default
	// With Sync on, a place Alibi has for all sites moves Windows there instead. Off by default: it
	// moves everything on the computer, not just the browser.
	FollowAlibi bool `json:"followAlibi"`
	Alerts      bool `json:"alerts"` // notify when the connection isn't where it should be
	Sound       bool `json:"sound"`
	EdgeLine    bool `json:"edgeLine"` // a red line along the top of the screen while something's wrong
	// The country that counts as home: DNS going through it while the connection comes out
	// elsewhere is a leak. Empty: the country of the time zone Windows had before the companion.
	Home string `json:"homeCountry,omitempty"`
	// If set, anywhere else is wrong. Blocked countries are always wrong.
	Allowed []string `json:"allowedCountries,omitempty"`
	Blocked []string `json:"blockedCountries,omitempty"`
}

// followsAlibi reports whether a place in Alibi moves the system's clock: the time zone sync on, and
// Follow Alibi's location with it.
func (s settings) followsAlibi() bool { return s.Sync && s.FollowAlibi }

func defaultSettings() settings {
	// Alerts on, as Whereabouts colours its menu bar and notifies; the sound and the red line are for you
	// to turn on.
	return settings{Alerts: true}
}

// loadSettings reads settings.json; anything it doesn't say keeps its default.
func loadSettings(path string) settings {
	s := defaultSettings()
	if b, err := os.ReadFile(path); err == nil {
		json.Unmarshal(b, &s)
	}
	norm := func(codes []string) []string {
		var out []string
		for _, c := range codes {
			if c = strings.ToUpper(strings.TrimSpace(c)); countryPattern.MatchString(c) {
				out = append(out, c)
			}
		}
		return out
	}
	s.Allowed, s.Blocked = norm(s.Allowed), norm(s.Blocked)
	if s.Home = strings.ToUpper(strings.TrimSpace(s.Home)); !countryPattern.MatchString(s.Home) {
		s.Home = ""
	}
	return s
}

func saveSettings(path string, s settings) error {
	b, _ := json.MarshalIndent(s, "", "  ")
	return writeFileAtomic(path, append(b, '\n'), 0o644)
}

// leakReport is where the computer's traffic comes out, besides the connection itself.
type leakReport struct {
	Checked time.Time
	// IPv6: "" not checked, "unknown" failed, otherwise where it comes out.
	IPv6    string
	IPv6At  geoAnswer
	IPv6Err string
	// The DNS resolver the computer's lookups reach, as the internet sees it.
	DNS    geoAnswer
	DNSErr string
}

// DNS and IPv6 probes run outside the tray lock. Their results belong only to
// the connection that started them, even if a later exit reuses the same IP.
type connectionState struct {
	lastReport uint64
	place      cover
	looked     bool
	lookErr    error
	vpn        bool
	generation uint64
	leaks      leakReport
}

func (s *connectionState) recordConnection(r agentReport) (accepted, recheck bool) {
	if r.Sequence <= s.lastReport {
		return false, false
	}
	s.lastReport = r.Sequence
	changed := s.vpn != r.VPN || (s.lookErr != nil) != (r.Err != nil)
	s.vpn, s.lookErr = r.VPN, r.Err
	if r.Place.Country != "" {
		changed = changed || !s.looked || r.Place.IP != s.place.IP || r.Place.Country != s.place.Country
		s.place, s.looked = r.Place, true
	}
	if !changed {
		return true, false
	}
	s.generation++
	s.leaks = leakReport{}
	return true, s.looked && s.lookErr == nil
}

func (s *connectionState) recordLeaks(generation uint64, r leakReport) bool {
	if s.generation != generation || !s.looked || s.lookErr != nil {
		return false
	}
	s.leaks = r
	return true
}

// leakChecker looks at IPv6 and DNS. Its parts are swapped out in tests.
type leakChecker struct {
	resolverIP func(context.Context) (string, error)
	about      func(context.Context, string) (geoAnswer, error)
	overIPv6   func(context.Context) (geoAnswer, error)
}

func newLeakChecker(g *geoJS) leakChecker {
	return leakChecker{resolverIP: resolverIP, about: remembered(g.about, time.Hour, time.Now), overIPv6: g.overIPv6}
}

// remembered keeps where an address is for a while, as Whereabouts does with DNS resolvers: the checks
// every 5 minutes keep asking about the same one, and a resolver doesn't move.
func remembered(about func(context.Context, string) (geoAnswer, error), keep time.Duration, now func() time.Time) func(context.Context, string) (geoAnswer, error) {
	type answer struct {
		at time.Time
		geoAnswer
	}
	var mu sync.Mutex
	seen := map[string]answer{}
	return func(ctx context.Context, ip string) (geoAnswer, error) {
		mu.Lock()
		hit, ok := seen[ip]
		mu.Unlock()
		if ok && now().Sub(hit.at) < keep {
			return hit.geoAnswer, nil
		}
		a, err := about(ctx, ip)
		if err == nil && a.Country != "" {
			mu.Lock()
			seen[ip] = answer{now(), a}
			mu.Unlock()
		}
		return a, err
	}
}

// resolverIP asks whoami.akamai.net, whose servers answer with the address of the DNS resolver
// that asked them: where the computer's DNS lookups come out.
func resolverIP(ctx context.Context) (string, error) {
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, "whoami.akamai.net")
	if err != nil {
		return "", err
	}
	for _, a := range addrs {
		if a.IP.To4() != nil {
			return a.IP.String(), nil
		}
	}
	if len(addrs) > 0 {
		return addrs[0].IP.String(), nil
	}
	return "", errors.New("no answer")
}

func (c leakChecker) check(ctx context.Context) leakReport {
	r := leakReport{Checked: time.Now()}
	if ip, err := c.resolverIP(ctx); err != nil {
		r.DNSErr = err.Error()
	} else if at, err := c.about(ctx, ip); err != nil {
		r.DNS, r.DNSErr = geoAnswer{IP: ip}, err.Error()
	} else {
		at.IP = ip
		r.DNS = at
		if at.Country == "" {
			r.DNSErr = "No country in the DNS resolver lookup"
		}
	}
	if at, err := c.overIPv6(ctx); err != nil {
		r.IPv6, r.IPv6Err = "unknown", err.Error()
	} else if at.Country == "" {
		r.IPv6, r.IPv6Err = "unknown", "No country in the IPv6 lookup"
	} else {
		r.IPv6, r.IPv6At = "seen", at
	}
	return r
}

type verdict int

const (
	unknown verdict = iota // no answer yet, or offline
	fine
	wrong
)

// Pending checks change the icon, but only a verified recovery clears a warning.
type alertState struct{ problems string }

func (a *alertState) update(v verdict, problems string) bool {
	if v == unknown || problems == a.problems {
		return false
	}
	a.problems = problems
	return true
}

// judge says whether the connection is where it's meant to be, and if not, why, in sentences for an
// alert. home is the home country ("" when unknown).
func judge(place cover, leaks leakReport, home string, s settings) (verdict, []string) {
	if place.Country == "" {
		return unknown, nil
	}
	name := func(code string) string {
		if n := countryNames[code]; n != "" {
			return n
		}
		return code
	}
	var problems []string
	switch {
	case slices.Contains(s.Blocked, place.Country):
		problems = append(problems, fmt.Sprintf("Your connection comes out in %s, which you blocked.", name(place.Country)))
	case len(s.Allowed) > 0 && !slices.Contains(s.Allowed, place.Country):
		problems = append(problems, fmt.Sprintf("Your connection comes out in %s, which isn't one of your countries.", name(place.Country)))
	}
	// With no countries picked, every place passes, as in Whereabouts: coming out at home is fine.
	away := place.Country != home
	if leaks.IPv6At.Country != "" && leaks.IPv6At.Country != place.Country {
		problems = append(problems, fmt.Sprintf("IPv6 traffic comes out in %s, outside the VPN.", name(leaks.IPv6At.Country)))
	}
	if away && home != "" && leaks.DNS.Country == home {
		problems = append(problems, fmt.Sprintf("DNS lookups go through %s, outside the VPN.", describe(leaks.DNS)))
	}
	if len(problems) > 0 {
		return wrong, problems
	}
	if leaks.IPv6 != "seen" || leaks.IPv6At.Country == "" || leaks.DNS.Country == "" || leaks.DNSErr != "" || leaks.Checked.IsZero() {
		return unknown, nil
	}
	return fine, nil
}

// describe names where an address is: "Frankfurt, Germany (Cloudflare, Inc.)".
func describe(a geoAnswer) string {
	var where []string
	if a.City != "" {
		where = append(where, a.City)
	}
	if a.CountryName != "" {
		where = append(where, a.CountryName)
	}
	text := strings.Join(where, ", ")
	switch {
	case text == "" && a.Org == "":
		return a.IP
	case text == "":
		return a.Org
	case a.Org != "":
		return text + " (" + a.Org + ")"
	}
	return text
}

// homeCountry is the country that counts as home: the one set, or the home time zone's.
func homeCountry(s settings, homeZone string) string {
	if s.Home != "" {
		return s.Home
	}
	return zoneCountries[homeZone]
}
