#!/usr/bin/env python3
"""Write regions-index.json: every region Rimal offers, its outline and the newest file of each pack.

    GH_TOKEN=... python3 scripts/build_index.py owner/repo plan.json regions-index.json

The app downloads this one small file to show the region list and to find the files to install.
Saudi Arabia keeps its original releases ("pack-<kind>-<date>"); every other region has one release per build,
"region-<id>-<date>", holding <id>-map/terrain/satellite/routing-<date> files.
"""
import json, re, subprocess, sys


def releases(repo):
    jq = '.[] | {tag_name, assets: [.assets[] | {name, size, browser_download_url}]} | tojson'
    out = subprocess.run(['gh', 'api', '--paginate', f'repos/{repo}/releases?per_page=100', '--jq', jq], check=True, capture_output=True, text=True).stdout
    return [json.loads(l) for l in out.splitlines() if l.strip()]


def main():
    repo, plan_file, out = sys.argv[1:4]
    plan = json.load(open(plan_file))
    rels = releases(repo)
    packs = {}
    for rel in rels:
        tag = rel['tag_name']
        m = re.match(r'^region-([a-z0-9_]+)-(\d{8})$', tag)
        if m:
            rid, ver = m.groups()
            for a in rel['assets']:
                k = re.match(rf'^{rid}-(map|terrain|satellite|routing)-\d{{8}}\.', a['name'])
                if not k: continue
                cur = packs.setdefault(rid, {}).get(k.group(1))
                if not cur or cur['version'] < ver:
                    packs[rid][k.group(1)] = {'version': ver, 'size': a['size'], 'name': a['name'], 'url': a['browser_download_url']}
            continue
        m = re.match(r'^pack-(map|terrain|satellite|poi|routing)(?:-([a-z]{2}))?-(\d{8})', tag)
        if m and rel['assets']:
            kind, quad, ver = m.groups()
            a = rel['assets'][0]
            key = f'{kind}-{quad}' if quad else kind
            cur = packs.setdefault('ksa', {}).get(key)
            if not cur or cur['version'] < ver:
                packs['ksa'][key] = {'version': ver, 'size': a['size'], 'name': a['name'], 'url': a['browser_download_url']}
    regions = []
    for rid, e in plan.items():
        if rid not in packs: continue
        regions.append({**{k: e[k] for k in ('id', 'country', 'name', 'bbox', 'poly')}, 'packs': packs[rid]})
    regions.sort(key=lambda r: (r['country'], r['name']))
    json.dump({'v': 1, 'regions': regions}, open(out, 'w'), separators=(',', ':'))
    print(f'{len(regions)} regions in the index')


if __name__ == '__main__':
    main()
