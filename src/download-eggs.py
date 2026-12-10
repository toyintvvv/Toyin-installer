#!/usr/bin/env python3
"""Fetch and validate the official Pterodactyl egg JSON repositories."""
import json
import os
import shutil
import subprocess
import sys

ROOT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '/tmp/toyin-eggs')
REPOS = [
    ('https://github.com/pterodactyl/game-eggs.git', 'games'),
    ('https://github.com/pterodactyl/generic-eggs.git', 'generic'),
    ('https://github.com/pterodactyl/application-eggs.git', 'applications'),
]

def run(args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT).strip()

os.makedirs(ROOT, exist_ok=True)
total = 0
for url, name in REPOS:
    dest = os.path.join(ROOT, name)
    if os.path.isdir(os.path.join(dest, '.git')):
        run(['git', '-C', dest, 'fetch', '--depth', '1', 'origin'])
        run(['git', '-C', dest, 'reset', '--hard', 'FETCH_HEAD'])
        run(['git', '-C', dest, 'clean', '-fdx'])
    else:
        if os.path.exists(dest):
            shutil.rmtree(dest)
        run(['git', 'clone', '--depth', '1', url, dest])

    remote = run(['git', '-C', dest, 'remote', 'get-url', 'origin']).rstrip('/')
    expected = url.removesuffix('.git').rstrip('/')
    if remote.removesuffix('.git').rstrip('/') != expected:
        raise SystemExit('Unexpected Git remote for official egg repository: ' + remote)

    commit = run(['git', '-C', dest, 'rev-parse', 'HEAD'])
    count = 0
    for base, dirs, files in os.walk(dest):
        dirs[:] = [d for d in dirs if d != '.git']
        for filename in files:
            if not filename.lower().endswith('.json'):
                continue
            full = os.path.join(base, filename)
            try:
                with open(full, encoding='utf-8') as f:
                    data = json.load(f)
                if data.get('meta', {}).get('version') not in ('PTDL_v1', 'PTDL_v2'):
                    continue
                if not isinstance(data.get('name'), str) or not data['name'].strip():
                    continue
                count += 1
            except (OSError, UnicodeError, json.JSONDecodeError, AttributeError):
                continue
    print(f'REPO={name} COMMIT={commit} VALID_EGG_FILES={count}')
    total += count

print(f'REPOS={len(REPOS)} EGG_FILES={total} FAILED=0')
if total < 100:
    raise SystemExit('Too few valid egg JSON files were found in the official repositories.')
