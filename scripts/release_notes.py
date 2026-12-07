"""Turn release-notes.md into the published notes for one version.

python scripts/release_notes.py VERSION        -> writes notes.md (release page + app) and notes.json (manual)
python scripts/release_notes.py VERSION --rotate -> moves the notes into CHANGELOG.md and empties release-notes.md
"""
import json, re, sys, datetime, pathlib
ver = sys.argv[1]
src = pathlib.Path('release-notes.md').read_text()
body = re.sub(r'<!--.*?-->', '', src, flags=re.S)
sec = {'new': [], 'removed': []}
cur = None
for line in body.splitlines():
    h = line.strip().lower()
    if h.startswith('## new'): cur = 'new'; continue
    if h.startswith('## removed'): cur = 'removed'; continue
    if cur and line.strip().startswith('- '): sec[cur].append(line.strip()[2:].strip())
if '--rotate' not in sys.argv:
    md = [f"## What's new in {ver}"] + ([f'- {x}' for x in sec['new']] or ['- No changes you would notice in this version.'])
    md += ['', "## What's removed"] + ([f'- {x}' for x in sec['removed']] or ['- Nothing was removed.'])
    pathlib.Path('notes.md').write_text('\n'.join(md) + '\n')
    pathlib.Path('notes.json').write_text(json.dumps(sec))
    print('\n'.join(md))
else:
    if not (sec['new'] or sec['removed']): sys.exit(0)
    entry = [f"## {ver} – {datetime.date.today().isoformat()}", '### New'] + [f'- {x}' for x in sec['new']]
    if sec['removed']: entry += ['### Removed'] + [f'- {x}' for x in sec['removed']]
    cl = pathlib.Path('CHANGELOG.md'); text = cl.read_text()
    i = text.find('\n## ')
    cl.write_text(text[:i + 1] + '\n'.join(entry) + '\n\n' + text[i + 1:] if i >= 0 else text + '\n' + '\n'.join(entry) + '\n')
    head = src[:src.find('-->') + 3] if '-->' in src else ''
    pathlib.Path('release-notes.md').write_text(head + '\n## New\n\n## Removed\n')
