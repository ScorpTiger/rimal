# Privacy policy

This policy covers the Rimal off-road navigator app for Android (including Android Auto). Last updated: 8 December 2026.

## Short version

Rimal has no account, no ads, no analytics and no tracking. Your position, trips, photos, logs and settings stay on your device. Nothing about you is collected by the app's maker.

## What stays on your device

- Your GPS position, recorded trips, waypoints, routes and imported tracks
- Photos you take in the app
- Fuel log, service checklist, trip checklist and settings
- The activity log (a record of app events for finding bugs), kept for 14 days

None of this is sent anywhere. You can export or share it yourself (backup file, GPX, activity log), and you choose where it goes.

## Location

Rimal uses your device's location to show where you are, record trips you start, guide you along a route, and show the map on Android Auto. While you record a trip, navigate (Go To, a route or a trip) or use Android Auto, Rimal keeps using location with the screen locked, and Android shows a notification while it does. Rimal does not use location for anything else.

## When Rimal goes online

Rimal downloads only what it needs, from these services:

| Service | What for | What the request contains |
|---|---|---|
| GitHub (github.com, raw.githubusercontent.com) | Map packs, app updates, the user manual, and a small settings file the owner can use to switch a feature off | The file being downloaded |
| EOX (tiles.maps.eox.at) | Satellite imagery | The map tile being viewed or downloaded |
| Amazon Web Services open data | Terrain (heights) | The map tile being viewed or downloaded |
| Open-Meteo (api.open-meteo.com) | Weather forecast | The position the forecast is for |

These services receive your internet address, as with any download, under their own privacy policies. Rimal sends nothing else.

If you enter your own imagery address in Maps → Satellite & areas, Rimal downloads map tiles from that address instead of EOX. That server is chosen by you and works under its own terms.

When you tap Share or Send location by SMS, the message you send contains a map link to your position (maps.google.com). It goes only to the person you choose.

## Convoy

The convoy feature shares your position with your group over your own LoRa radio (Meshtastic). Rimal itself does not send convoy positions over the internet. If you set up your Meshtastic radios to forward messages over the internet (MQTT), that is done by the radios and the Meshtastic network, under their own terms.

## Children

Rimal is not directed at children.

## Contact

Questions about this policy: open an issue on https://github.com/ScorpTiger/rimal
