"""Baut die ZIPs für den Download: python build.py -> dist/"""
import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).parent
FILES = ['background.js', 'content.js', 'playlist.js', 'player.html', 'player.css', 'player.js',
         'popup.html', 'popup.css', 'popup.js', 'icons', 'vendor']


def firefox(manifest):
    m = json.loads(json.dumps(manifest))
    for key in ('minimum_chrome_version', 'incognito'):  # kennt Firefox nicht bzw. nicht als "split"
        del m[key]
    m['background'] = {'scripts': ['background.js'], 'type': 'module'}
    m['browser_specific_settings'] = {
        'gecko': {
            'id': 'm3u8-direktplayer@geheimfalten.github.io',
            'strict_min_version': '128.0',
            'data_collection_permissions': {'required': ['none']},
        },
    }
    # Der Firefox-Standard würde http-Streams stillschweigend auf https umbiegen.
    m['content_security_policy'] = {'extension_pages': "script-src 'self'; object-src 'self'"}
    return m


def pack(name, manifest):
    out = ROOT / 'dist' / f'm3u8-player-{name}.zip'
    # Chromium lädt einen Ordner, Firefox liest die ZIP selbst und erwartet das Manifest ganz oben.
    top = '' if name == 'firefox' else 'm3u8-player/'
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr(f'{top}manifest.json', json.dumps(manifest, ensure_ascii=False, indent=2))
        for entry in FILES:
            path = ROOT / entry
            for f in sorted(path.rglob('*')) if path.is_dir() else [path]:
                z.write(f, top + f.relative_to(ROOT).as_posix())
    print(out.relative_to(ROOT), f'{out.stat().st_size // 1024} KB')


if __name__ == '__main__':
    (ROOT / 'dist').mkdir(exist_ok=True)
    base = json.loads((ROOT / 'manifest.json').read_text(encoding='utf8'))
    pack('chrome-brave', base)
    pack('firefox', firefox(base))
