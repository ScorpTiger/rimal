// Writes public/licenses.txt: the licence notices of every library and font shipped inside the app.
// MIT, ISC and BSD licences require their copyright notice to travel with the app.
import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const out = ['Open-source licences', '====================', '',
  'This app contains the open-source software and fonts listed below. Each is used under its own licence, reproduced here.', ''];
const seen = new Set();
for (const [p, info] of Object.entries(lock.packages || {})) {
  if (!p.startsWith('node_modules/') || info.dev || info.devOptional) continue;
  const dir = path.join(root, p);
  const name = p.replace(/^.*node_modules\//, '');
  if (seen.has(name) || !fs.existsSync(dir)) continue;
  seen.add(name);
  const lic = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  const text = lic ? fs.readFileSync(path.join(dir, lic), 'utf8').trim() : `Licence: ${info.license || 'see package'}`;
  out.push('-'.repeat(72), `${name} ${info.version || ''}  (${info.license || 'see below'})`, '', text, '');
}
out.push('-'.repeat(72), 'Android libraries', '',
  'MapLibre Native for Android (org.maplibre.gl:android-sdk) — BSD 2-Clause. Copyright (c) 2021 MapLibre contributors; Copyright (c) 2014-2020 Mapbox, Inc.',
  'AndroidX (AppCompat, CoordinatorLayout, Core SplashScreen) and Android for Cars App Library (androidx.car.app) — Apache License 2.0, Copyright The Android Open Source Project. https://www.apache.org/licenses/LICENSE-2.0',
  '', '-'.repeat(72), 'Fonts', '',
  'Noto Sans — SIL Open Font License 1.1, Copyright 2012 Google Inc. https://openfontlicense.org',
  'Map fonts and map symbols are from Protomaps basemaps-assets (https://github.com/protomaps/basemaps-assets).', '');
fs.writeFileSync(path.join(root, 'public', 'licenses.txt'), out.join('\n'));
console.log(`licenses.txt: ${seen.size} packages`);
