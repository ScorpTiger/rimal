# Pre-rename audit (8 Dec 2026), work in progress

## Done (branch audit-wip, not yet published)
- Background GPS: trip recording, navigation and Android Auto keep receiving positions while the phone is locked
  (foreground service with a notification, only while one of those is active). Needs a field test on the phone.
- Test hook opening every screen, used for screenshots of all 27 screens on phone and car layouts (no script errors).

## Found, to fix
### Wrong or out-of-date text
- Trips and TrackBack screens say recording starts automatically; it starts only when you tap Record.
- About → Privacy still lists Esri; should list GitHub, EOX (imagery), AWS (terrain), Open-Meteo (weather).
- Activity log says "send the file to Claude"; should say send it to the app owner.
- About shows "v3.0"; should show the real version.
- Fuel log shows prices in SAR only; should follow the country/region.
- Convoy name example uses "Mukesh LC"; use a neutral example.
- Service checklist says intervals are typical for a Land Cruiser; say 4x4.
- Vehicle picker label "My Land Cruiser"; use a neutral label (trademark).
- 4.0.75 release note said recording continues in the background; only true after the background GPS fix.

### Layout
- More menu: Hiking mode is a tile after Settings & tools. Replace with a Driving / Hiking switch at the top.
- Settings & tools mixes user tools with developer tools (Flag issue, Test report, Activity log). Group them.
- Pitch & roll can be hidden only from inside the Pitch & roll screen; add a clear on/off in Settings.

### Legal / licences
- EOX imagery: non-commercial use is CC BY-NC-SA 4.0. Use EOX's current attribution wording
  ("EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024)"),
  label the imagery packs CC BY-NC-SA 4.0 on the release pages.
- OpenStreetMap: show "© OpenStreetMap contributors"; map packs are ODbL; say so on release pages.
- Terrain (Mapzen/AWS): add the full source list on a "Map data & licences" page.
- Open-Meteo: free use OK for a free app without ads/subscriptions; keep "Weather data by Open-Meteo.com" (CC BY 4.0).
- Open-source licences: the app ships MIT/ISC/BSD/Apache code (MapLibre, Capacitor, pmtiles, AndroidX, Car App
  Library) and Noto fonts (OFL). Add an "Open-source licences" page with the notices (BSD/MIT require it).
- Google Play: add PRIVACY.md (privacy policy URL needed for location apps); declare the location foreground
  service in Play Console; Android Auto apps are reviewed for driver distraction.
- Emergency numbers: if no region is installed, the app falls back to 112 even in Saudi Arabia. Add a built-in
  country lookup for the supported countries.

## Features requested
- Magnified offline map: allow zooming past the imagery's limit with smooth scaling, plus a "track focus" view
  (thicker high-contrast track, direction arrows, distance off track, auto-zoom).
- Pitch & roll on/off in Settings.
- Hidden goodies (easter eggs).

## Then
- Run all test suites, Android build, manual update, release notes, publish, save to Rimal History.
- Rename to Un Thadam ("Your Footprint") with the tent / 4x4 / Scorpius icon.
