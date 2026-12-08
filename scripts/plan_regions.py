#!/usr/bin/env python3
"""Resolve regions/regions.json into a build plan: bounding box, simplified outline and OSM source per region.

    python3 scripts/plan_regions.py all plan.json            # every region
    python3 scripts/plan_regions.py us_texas,in_south plan.json

Regions with a "geofabrik" path take their outline and .osm.pbf from Geofabrik's index; the others use their
own bounding box and cut road data out of a larger Geofabrik extract ("pbf"). Prints the matrix of region ids
to build as JSON on the last line (for GitHub Actions).
"""
import json, sys, time, urllib.request
from shapely.geometry import shape, box, mapping

GEOFABRIK = 'https://download.geofabrik.de/'


def main():
    want, out = sys.argv[1], sys.argv[2]
    regions = json.load(open('regions/regions.json'))['regions']
    import os
    if os.path.exists('geofabrik-index.json'):
        idx = json.load(open('geofabrik-index.json'))
    else:
      for attempt in range(6):   # Geofabrik is sometimes briefly unreachable from the build machines
        try:
            idx = json.load(urllib.request.urlopen(GEOFABRIK + 'index-v1.json', timeout=120)); break
        except OSError as e:
            if attempt == 5: raise
            print(f'Geofabrik index not reachable ({e}); retrying in 30 s', file=sys.stderr); time.sleep(30)
    by_path = {}
    for f in idx['features']:
        pbf = f['properties'].get('urls', {}).get('pbf', '')
        if pbf.startswith(GEOFABRIK) and f.get('geometry'):
            path = pbf[len(GEOFABRIK):].replace('-latest.osm.pbf', '').split('/')
            if len(path) > 1 and path[-1] == path[-2]: path = path[:-1]   # "asia/india/india" -> "asia/india"
            by_path['/'.join(path)] = f
    plan, missing = {}, []
    for r in regions:
        e = {k: r[k] for k in ('id', 'country', 'name')}
        if r.get('legacy'):
            e['bbox'] = r['bbox']; e['poly'] = mapping(box(*r['bbox'])); e['legacy'] = True
        elif r.get('geofabrik'):
            f = by_path.get(r['geofabrik'])
            if not f: missing.append(r['geofabrik']); continue
            g = shape(f['geometry'])
            if g.bounds[2] - g.bounds[0] > 180:
                # Crosses the 180° line (Alaska's outer Aleutians): keep the side with most of the land,
                # otherwise the box would wrap round the whole world.
                west, east = g.intersection(box(-180, -90, 0, 90)), g.intersection(box(0, -90, 180, 90))
                g = west if west.area >= east.area else east
            e['bbox'] = [round(v, 4) for v in g.bounds]
            e['poly'] = mapping(g.simplify(0.05, preserve_topology=True))
            e['pbf'] = f['properties']['urls']['pbf']
        else:
            e['bbox'] = r['bbox']; e['poly'] = mapping(box(*r['bbox']))
            f = by_path.get(r['pbf'])
            e['pbf'] = f['properties']['urls']['pbf'] if f else GEOFABRIK + r['pbf'] + '-latest.osm.pbf'
        plan[r['id']] = e
    if missing:
        print('::warning::Not found in the Geofabrik index (skipped): ' + ', '.join(missing))
        print(f'index has {len(idx["features"])} features, {len(by_path)} with outlines; e.g. ' + ', '.join(sorted(by_path)[:8]))
        print('sample properties: ' + json.dumps(idx['features'][0]['properties'])[:600])
    json.dump(plan, open(out, 'w'))
    ids = [i for i, e in plan.items() if not e.get('legacy') and (want == 'all' or i in want.split(','))]
    print(f'{len(ids)} regions to build')
    print(json.dumps(ids))


if __name__ == '__main__':
    main()
