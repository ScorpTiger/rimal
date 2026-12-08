# Rimal – changes in every version

Newest first. Builds that only changed internal test or build tools are not listed.

## 4.0.78 – 2026-12-08
### New
- Recording and navigation now keep working when the phone is locked or another app is open (version 4.0.75 said this, but it only worked while the screen was on). Android shows a notification "Rimal is using your location" while it does this.
- Track focus: tap 🔍 while following a route or trip for a close-up, heading-up view with arrows on the track. Choose how close in Settings → Track focus zoom.
- When you leave a route or trip, the bar now says Steer left or Steer right and how far away the track is.
- Settings → Pitch & roll gauges on the map: switch the tilt gauges off if you don't want them.
- More menu: a Driving / Hiking switch at the top, and Trips & tracks added. Settings & tools is now grouped into On the trip, Vehicle, Conditions & safety, App, and Help fix problems.
- Emergency numbers work even before any map region is installed.
- The fuel log uses the currency of the country you are in.
- About shows the real version number, the full map, imagery, terrain and weather credits, and every open-source licence. The privacy text now lists every service Rimal contacts.
- When a region is chosen but its street map isn't downloaded yet, the map says so and has a Download now button.
- A few small surprises are hidden in the app.
### Removed
- The "Hiking mode" tile under Settings in the More menu — Why: it is now the Driving / Hiking switch at the top of More, which is easier to find.
- The vehicle name "Land Cruiser" in the vehicle list (now "Classic 4×4"; same picture) — Why: Land Cruiser is a Toyota trademark, and the app should not use brand names.

## 4.0.75 – 2026-12-08
### New
- The phone's Back button now works inside Rimal: it goes back to the previous screen, then closes it, then leaves route planning. On the map, press Back twice to send Rimal to the background; a trip being recorded or a route being followed keeps running.

## 4.0.74 – 2026-12-08
### New
- Remote off switch: if a feature ever has to stop (for example for legal reasons), the Rimal owner can switch it off for everyone without waiting for them to update. Navigation, trips and maps already on your phone always keep working.
- The update screen now shows what is new and what was removed in the new version, and why, before you install it.
- Occasional notices from the Rimal owner are shown once inside the app.

## 4.0.73 – 2026-12-07
### New
- Map builds for other countries handle western and southern coordinates, and retry failed downloads

## 4.0.72 – 2026-12-07
### New
- App and manual are worldwide, no longer Saudi-only
- Emergency numbers for the country you are in
- Convoy radio bands for each country
### Removed
- Laptop tool for zoom-18 satellite maps — Why: It used Esri imagery, which Esri's terms do not allow for offline use

## 4.0.69 – 2026-12-07
### New
- Worldwide maps: US states, India zones, Australia, UAE and Qatar
- Maps are offered for where you are
- Generic vehicle icons (Land Cruiser kept) and hiking icons (man, woman, dog, cat, horse) in any colour
### Removed
- Automatic download of the Saudi maps on first start — Why: The app is now used worldwide, so you choose your own regions first

## 4.0.68 – 2026-12-07
### New
- Google Play version of the app (updates come from the Play Store)
### Removed
- Esri satellite imagery, including the zoom-18 area downloads; previously downloaded Esri areas are hidden — Why: Esri's terms of use do not allow its imagery to be stored for offline use outside Esri's own apps
- Country borders on the map — Why: Borders are disputed in several places in the world; leaving them out avoids showing one side's view as fact

## 4.0.66 – 2026-12-07
### New
- Android Auto: correct setup instructions (a Google Play install is needed)
### Removed
- Advice to turn on 'Unknown sources' in Android Auto — Why: It was wrong: Android Auto only shows navigation apps installed from Google Play

## 4.0.65 – 2026-12-07
### New
- Change the colour of saved trips, routes and imported tracks

## 4.0.64 – 2026-12-07
### New
- Android Auto: more label fixes and diagnostics

## 4.0.63 – 2026-12-07
### New
- Android Auto: fixed street names not drawing on the car screen

## 4.0.62 – 2026-12-07
### New
- Android Auto: simpler label text for the car map engine

## 4.0.61 – 2026-12-07
### New
- Android Auto: map fonts and symbols load from the app itself

## 4.0.58 – 2026-12-07
### New
- Android Auto: street names on the car map
- User manual: qibla, hiking, Android Auto

## 4.0.56 – 2026-12-07
### New
- Qibla finder (flat-phone compass, 3D car view, line to Makkah)
- Hiking mode (dotted track, pace)
- Android Auto: car screen with Rimal's offline street map, turn card, route, trip, waypoints, convoy and qibla

## 4.0.53 – 2026-12-03
### New
- User manual: car gadgets, convoy, photos, USB GPS, safety note

## 4.0.52 – 2026-12-03
### New
- Battery monitor, convoy radios, photo journal, USB GPS, spoken position, highway exit prompts, safety note

## 4.0.51 – 2026-11-26
### New
- Road directions to a desert spot: drives to the nearest road, then guides you off-road

## 4.0.50 – 2026-11-26
### New
- User manual: road directions

## 4.0.49 – 2026-11-26
### New
- Road directions: cleaner routes and fewer repeated voice prompts; manual updated

## 4.0.48 – 2026-11-26
### New
- Road directions inside the app, as an optional download

## 4.0.47 – 2026-11-26
### New
- Road directions: routing engine and routing map pack

## 4.0.46 – 2026-11-26
### New
- Service checklist: arrange items in your own order or sort by urgency

## 4.0.44 – 2026-11-26
### New
- Version 4.1: fixed downloads on Android 10 (maps, app update, manual)
- Downloads continue in the background and after a restart
- Backup includes fuel log and service checklist
- Save downloaded areas as map files
- Pitch and roll reset
- Clearer card when a map is missing

## 4.0.43 – 2026-11-25
### New
- Area downloads: one-tap switch to Esri imagery when the current imagery stops below zoom 18 (removed in 4.0.68)

## 4.0.42 – 2026-11-25
### New
- App builds: the signing key is read more reliably

## 4.0.39 – 2026-11-25
### New
- User manual: GPS accuracy, settings and troubleshooting

## 4.0.38 – 2026-11-25
### New
- Better GPS accuracy: snaps to roads on streets and learns a correction for your GPS (also used off-road)

## 4.0.37 – 2026-11-25
### New
- Choose which map packs to download (Maps → Updates & files)

## 4.0.33 – 2026-11-25
### New
- Version 4: phone layout, tap to hide buttons, in-app app updates, user manual inside the app and on every release, voice guidance, service checklist, area downloads that can be resumed, send the activity log
### Removed
- Automatic trip recording at start-up (now recording starts only when you tap Record) — Why: Recording without being asked filled storage and drained battery on the head unit
- Automatic download of maps for all regions — Why: Only Saudi maps were downloaded automatically, to save data and storage

## 4.0.32 – 2026-11-24
### New
- Permanent signing key: updates now install over the old app and keep your data

## 4.0.31 – 2026-11-24
### New
- Laptop tool update (same zoom-18 Esri tool as 4.0.29)

## 4.0.30 – 2026-11-24
### New
- Laptop tool example now uses AlUla town as the sample location

## 4.0.29 – 2026-11-24
### New
- Laptop tool to build a zoom-18 satellite map of a circle around a point, for copying by USB. Used Esri imagery (removed later, see 4.0.72)

## 4.0.28 – 2026-11-24
### New
- Same fix for USB maps with older file names (avoids a 4 GB re-download)

## 4.0.27 – 2026-11-24
### New
- Maps copied in by USB are recognised as current, so they are not downloaded again

## 4.0.26 – 2026-11-24
### New
- Night-vision screen: red, deep red, amber or green tint with adjustable dimming, quick switch on the map

## 4.0.25 – 2026-11-24
### New
- iPad: dashboard and buttons stay above the map

## 4.0.21 – 2026-11-24
### New
- Faster on the head unit (less background logging)

## 4.0.20 – 2026-11-24
### New
- Uses less battery: the speed check runs for 2 seconds a minute instead of all the time

## 4.0.19 – 2026-11-24
### New
- Instructions updated for the new features and Gaia import

## 4.0.18 – 2026-11-24
### New
- Version 3: activity recorder, stargazing planner, fuel log, trip checklist, Gaia GPS zip/KMZ import, heat warning, desert tracks

## 4.0.17 – 2026-11-24
### New
- iPad: fixed the app's start-up address

## 4.0.16 – 2026-11-24
### New
- Lite mode for slower head units
- Import several map files from USB at once
- Land Cruiser vehicle icon
- Fixed a stray line drawn across tracks

## 4.0.15 – 2026-11-23
### New
- Clearer first start, based on the head-unit test

## 4.0.14 – 2026-11-23
### New
- The app shows why it cannot start instead of a blank screen

## 4.0.13 – 2026-11-23
### New
- First iPad version of the app (test build)
- Field-test report

## 4.0.12 – 2026-11-23
### New
- Weather waits longer and retries once on weak connections

## 4.0.11 – 2026-11-23
### New
- Pitch and roll gauges work with an upright head-unit mounting

## 4.0.10 – 2026-11-23
### New
- Fixed: downloaded map files now save correctly on Android

## 4.0.9 – 2026-11-23
### New
- Fixed map downloads and weather on Android

## 4.0.8 – 2026-11-23
### New
- Clearer error messages when the map or weather cannot load

## 4.0.3 – 2026-11-23
### New
- App icon made from your Land Cruiser photo

## 4.0.2 – 2026-11-23
### New
- The app file is published as a public download on GitHub

## 4.0.1 – 2026-11-23
### New
- First version of Rimal: offline off-road navigation with street and track map, satellite imagery, terrain, GPS tracking and trip recording
