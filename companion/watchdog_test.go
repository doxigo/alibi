package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if got := loadSettings(path); got.Sync || !got.Alerts || got.Sound || got.EdgeLine {
		t.Errorf("defaults: %+v", got)
	}
	os.WriteFile(path, []byte(`{"sound": false, "timezoneSync": true, "allowedCountries": ["no", " se ", "bogus", "X1"], "homeCountry": "ir"}`), 0o644)
	got := loadSettings(path)
	if got.Sound || !got.Sync || !slices.Equal(got.Allowed, []string{"NO", "SE"}) || got.Home != "IR" {
		t.Errorf("read back: %+v", got)
	}
	got.EdgeLine = false
	if err := saveSettings(path, got); err != nil {
		t.Fatal(err)
	}
	if again := loadSettings(path); again.EdgeLine || again.Sound || !slices.Equal(again.Allowed, got.Allowed) {
		t.Errorf("round trip: %+v", again)
	}
	os.WriteFile(path, []byte(`not json`), 0o644)
	if broken := loadSettings(path); !reflect.DeepEqual(broken, defaultSettings()) {
		t.Errorf("a broken file should read as the defaults: %+v", broken)
	}
}

// Where a DNS resolver is gets asked once an hour, not at every check.
func TestResolverPlacesAreRemembered(t *testing.T) {
	asked := 0
	about := func(context.Context, string) (geoAnswer, error) {
		asked++
		return geoAnswer{Country: "DE"}, nil
	}
	clock := time.Unix(1_761_217_200, 0)
	cached := remembered(about, time.Hour, func() time.Time { return clock })
	for range 3 {
		if a, err := cached(context.Background(), "192.0.2.53"); err != nil || a.Country != "DE" {
			t.Fatalf("%+v %v", a, err)
		}
		clock = clock.Add(5 * time.Minute)
	}
	cached(context.Background(), "198.51.100.53") // another resolver: asked about
	if asked != 2 {
		t.Errorf("asked GeoJS %d times, want once per resolver", asked)
	}
	clock = clock.Add(time.Hour)
	cached(context.Background(), "192.0.2.53")
	if asked != 3 {
		t.Errorf("asked %d times, want again after an hour", asked)
	}
}

func at(country string) cover {
	return cover{Timezone: "Etc/UTC", Country: country, CountryName: countryNames[country]}
}

func TestJudge(t *testing.T) {
	s := defaultSettings()
	matching := func(country string) leakReport {
		return leakReport{Checked: time.Now(), IPv6: "seen", IPv6At: geoAnswer{Country: country}, DNS: geoAnswer{IP: "1.1.1.1", Country: "DE"}}
	}
	none := matching("TJ")
	for _, c := range []struct {
		name  string
		place cover
		leaks leakReport
		home  string
		s     settings
		want  verdict
		says  string
	}{
		{"no answer yet", cover{}, none, "IR", s, unknown, ""},
		{"away from home", at("TJ"), none, "IR", s, fine, ""},
		// No countries picked: every place passes, at home too, as in Whereabouts.
		{"at home, no countries picked", at("IR"), matching("IR"), "IR", s, fine, ""},
		{"blocked home", at("IR"), matching("IR"), "IR", settings{Blocked: []string{"IR"}}, wrong, "in Iran, which you blocked"},
		{"home unknown", at("IR"), matching("IR"), "", s, fine, ""},
		{"blocked", at("RU"), matching("RU"), "IR", settings{Blocked: []string{"RU"}}, wrong, "in Russia, which you blocked"},
		{"not allowed", at("DE"), matching("DE"), "IR", settings{Allowed: []string{"NO", "SE"}}, wrong, "in Germany, which isn't one of your countries"},
		{"allowed", at("NO"), matching("NO"), "IR", settings{Allowed: []string{"NO", "SE"}}, fine, ""},
		// With a list of countries, home is just another country that isn't on it.
		{"allowed home", at("IR"), matching("IR"), "IR", settings{Allowed: []string{"IR"}}, fine, ""},
		{"IPv6 elsewhere", at("TJ"), leakReport{IPv6: "seen", IPv6At: geoAnswer{Country: "IR"}}, "IR", s, wrong, "IPv6 traffic comes out in Iran, outside the VPN"},
		{"IPv6 with the VPN", at("TJ"), matching("TJ"), "IR", s, fine, ""},
		{"DNS at home", at("TJ"), leakReport{DNS: geoAnswer{Country: "IR", CountryName: "Iran", City: "Tehran", Org: "TCI"}}, "IR", s, wrong, "DNS lookups go through Tehran, Iran (TCI), outside the VPN"},
		{"DNS abroad", at("TJ"), leakReport{Checked: time.Now(), IPv6: "seen", IPv6At: geoAnswer{Country: "TJ"}, DNS: geoAnswer{Country: "DE", CountryName: "Germany", Org: "Google LLC"}}, "IR", s, fine, ""},
	} {
		got, problems := judge(c.place, c.leaks, c.home, c.s)
		if got != c.want || (c.says != "" && !strings.Contains(strings.Join(problems, " "), c.says)) || (c.says == "" && len(problems) > 0) {
			t.Errorf("%s: %v %q, want %v saying %q", c.name, got, problems, c.want, c.says)
		}
	}
}

func TestRecoveryAlertWaitsForVerifiedResults(t *testing.T) {
	var alerts alertState
	if alerts.update(unknown, "") || alerts.update(fine, "") {
		t.Fatal("sent a recovery without a prior warning")
	}
	if !alerts.update(wrong, "DNS") || alerts.update(unknown, "") || alerts.update(wrong, "DNS") {
		t.Fatal("lost or repeated a warning while waiting for checks")
	}
	if !alerts.update(wrong, "IPv6") || alerts.update(unknown, "") || !alerts.update(fine, "") || alerts.update(fine, "") {
		t.Fatal("expected a changed warning followed by exactly one recovery")
	}
}

func TestDelayedReportCannotReplaceTheLatestConnection(t *testing.T) {
	g, _, reports := newAgent(t)
	g.found, g.have = exit("Asia/Tokyo", "JP"), true
	g.reassert()
	g.found = exit("Europe/Oslo", "NO")
	g.release()
	var s connectionState
	if accepted, recheck := s.recordConnection((*reports)[1]); !accepted || !recheck {
		t.Fatal("newer report did not request a check")
	}
	if accepted, recheck := s.recordConnection((*reports)[0]); accepted || recheck || s.place.Country != "NO" || s.generation != 1 {
		t.Fatalf("delayed report changed the current connection: %+v", s)
	}
}

func TestLeakChecksBelongToOneConnection(t *testing.T) {
	var s connectionState
	record := func(r agentReport) bool {
		r.Sequence = s.lastReport + 1
		accepted, recheck := s.recordConnection(r)
		if !accepted {
			t.Fatal("rejected an in-order report")
		}
		return recheck
	}
	a := agentReport{Place: cover{Country: "NO", IP: "192.0.2.1"}, VPN: true}
	b := agentReport{Place: cover{Country: "NO", IP: "192.0.2.2"}, VPN: true}
	report := leakReport{Checked: time.Now(), IPv6: "seen", IPv6At: geoAnswer{Country: "NO"}, DNS: geoAnswer{Country: "NO"}}
	if !record(a) || !s.recordLeaks(s.generation, report) {
		t.Fatal("first check not accepted")
	}
	before := s.generation
	if record(a) || s.leaks.Checked.IsZero() {
		t.Fatal("unchanged exit discarded a valid result")
	}
	if !record(b) || !s.leaks.Checked.IsZero() || s.recordLeaks(before, report) {
		t.Fatal("new exit reused a previous check")
	}
	if !record(a) || s.recordLeaks(before, report) {
		t.Fatal("returning to the previous IP accepted its old check")
	}
	offline := a
	offline.Err = errors.New("offline")
	if record(offline) || s.recordLeaks(s.generation, report) {
		t.Fatal("offline connection accepted a check")
	}
	if !record(a) || !s.recordLeaks(s.generation, report) {
		t.Fatal("reconnection didn't accept a new check")
	}
	a.VPN = false
	if !record(a) || !s.leaks.Checked.IsZero() {
		t.Fatal("VPN change reused a previous check")
	}
}

func TestMissingDNSCountryIsUnknownAndRetried(t *testing.T) {
	lookups := 0
	c := leakChecker{
		resolverIP: func(context.Context) (string, error) { return "192.0.2.1", nil },
		about: remembered(func(context.Context, string) (geoAnswer, error) {
			lookups++
			if lookups == 1 {
				return geoAnswer{}, nil
			}
			return geoAnswer{Country: "DE"}, nil
		}, time.Hour, time.Now),
		overIPv6: func(context.Context) (geoAnswer, error) { return geoAnswer{Country: "DE"}, nil },
	}
	r := c.check(context.Background())
	if got, _ := judge(at("DE"), r, "IR", defaultSettings()); got != unknown || r.DNSErr == "" {
		t.Fatalf("missing country: %v, %+v", got, r)
	}
	r = c.check(context.Background())
	if got, _ := judge(at("DE"), r, "IR", defaultSettings()); got != fine || lookups != 2 {
		t.Fatalf("retry: %v, %+v", got, r)
	}
}

func TestLeakChecker(t *testing.T) {
	c := leakChecker{
		resolverIP: func(context.Context) (string, error) { return "172.253.12.27", nil },
		about: func(_ context.Context, ip string) (geoAnswer, error) {
			return geoAnswer{Country: "DE", CountryName: "Germany", City: "Frankfurt", Org: "Google LLC"}, nil
		},
		overIPv6: func(context.Context) (geoAnswer, error) { return geoAnswer{}, errors.New("no route") },
	}
	r := c.check(context.Background())
	if r.IPv6 != "unknown" || r.IPv6Err == "" || r.DNS.IP != "172.253.12.27" || describe(r.DNS) != "Frankfurt, Germany (Google LLC)" || r.DNSErr != "" {
		t.Errorf("%+v", r)
	}
	c.overIPv6 = func(context.Context) (geoAnswer, error) { return geoAnswer{Country: "TJ"}, nil }
	c.resolverIP = func(context.Context) (string, error) { return "", errors.New("timeout") }
	r = c.check(context.Background())
	if r.IPv6 != "seen" || r.IPv6At.Country != "TJ" || r.DNSErr == "" {
		t.Errorf("%+v", r)
	}
}

func TestDescribe(t *testing.T) {
	for want, a := range map[string]geoAnswer{
		"1.1.1.1":                   {IP: "1.1.1.1"},
		"Cloudflare, Inc.":          {IP: "1.1.1.1", Org: "Cloudflare, Inc."},
		"Dushanbe, Tajikistan":      {City: "Dushanbe", CountryName: "Tajikistan"},
		"Tajikistan (Starlink)":     {CountryName: "Tajikistan", Org: "Starlink"},
		"Oslo, Norway (Telenor AS)": {City: "Oslo", CountryName: "Norway", Org: "Telenor AS"},
	} {
		if got := describe(a); got != want {
			t.Errorf("%+v: %q, want %q", a, got, want)
		}
	}
}

func TestHomeCountry(t *testing.T) {
	if got := homeCountry(settings{}, "Asia/Tehran"); got != "IR" {
		t.Errorf("Tehran: %q", got)
	}
	if got := homeCountry(settings{}, "Asia/Calcutta"); got != "IN" { // as Windows names it
		t.Errorf("Calcutta: %q", got)
	}
	if got := homeCountry(settings{Home: "DE"}, "Asia/Tehran"); got != "DE" {
		t.Errorf("set: %q", got)
	}
}

func TestDecodeKeepsWhatTheTrayShows(t *testing.T) {
	a, err := decodeGeoJS([]byte(`{"ip":"129.222.1.2","country_code":"TJ","country":"Tajikistan","city":"Dushanbe\u0007","organization_name":"Space Exploration Technologies Corporation","timezone":"Asia/Dushanbe"}`))
	if err != nil || a.City != "Dushanbe" || a.CountryName != "Tajikistan" || a.IP != "129.222.1.2" || !strings.HasPrefix(a.Org, "Space Exploration") {
		t.Errorf("%+v %v", a, err)
	}
	if long := clean(strings.Repeat("é", 100)); len([]rune(long)) != 60 {
		t.Errorf("clean kept %d runes", len([]rune(long)))
	}
}

func TestFailedChecksNeverLookHealthy(t *testing.T) {
	for _, err := range []error{context.DeadlineExceeded, errors.New("HTTP 500"), errors.New("no route")} {
		c := leakChecker{
			resolverIP: func(context.Context) (string, error) { return "1.1.1.1", nil },
			about:      func(context.Context, string) (geoAnswer, error) { return geoAnswer{Country: "DE"}, nil },
			overIPv6:   func(context.Context) (geoAnswer, error) { return geoAnswer{}, err },
		}
		report := c.check(context.Background())
		if got, _ := judge(at("DE"), report, "IR", defaultSettings()); got != unknown {
			t.Fatalf("%v: got %v", err, got)
		}
		c.overIPv6 = func(context.Context) (geoAnswer, error) { return geoAnswer{}, nil }
		if report := c.check(context.Background()); report.IPv6 != "unknown" {
			t.Fatalf("missing country: %+v", report)
		}
	}
	for _, report := range []leakReport{{}, {Checked: time.Now(), IPv6: "seen", DNSErr: "timeout"}} {
		if got, _ := judge(at("DE"), report, "IR", defaultSettings()); got != unknown {
			t.Fatalf("%+v: got %v", report, got)
		}
	}
}
