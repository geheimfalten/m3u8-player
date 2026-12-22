<div align="center">

<img src="icons/128.png" width="72" alt="">

# M3U8 Direktplayer

![Ein Klick auf Play: Der Player mit Werbung wird durch den schlanken Direktplayer ersetzt](docs/demo.gif)

## Download

### [⬇️ Chrome · Brave](https://github.com/geheimfalten/m3u8-player/releases/latest/download/m3u8-player-chrome-brave.zip) &nbsp;&nbsp;&nbsp; [⬇️ Firefox](https://github.com/geheimfalten/m3u8-player/releases/latest/download/m3u8-player-firefox.zip)

</div>

![Vorher: eingebetteter Player mit drei Werbeflächen. Nachher: nur das Video und eine Bedienleiste](docs/vorher-nachher.jpg)

## Installieren in Chrome und Brave

ZIP entpacken und den Ordner `m3u8-player` dort ablegen, wo er bleiben kann. Dann `brave://extensions` oder `chrome://extensions` öffnen:

![1: Entwicklermodus einschalten. 2: Entpackte Erweiterung laden](docs/installation-chrome-brave.png)

**1** einschalten, **2** anklicken, den Ordner `m3u8-player` auswählen. Offene Seiten neu laden, fertig.

## Installieren in Firefox

ZIP **nicht** entpacken. `about:debugging#/runtime/this-firefox` öffnen:

![1: Temporäres Add-on laden](docs/installation-firefox.png)

**1** anklicken und die ZIP auswählen.

> [!NOTE]
> Firefox vergisst das Add-on beim Beenden, weil es nicht von Mozilla signiert ist. Nach jedem Neustart also einmal neu laden. Ab Firefox 128.

## Bedienen

<img src="docs/menue.png" width="330" align="right" alt="Menü mit den Knöpfen Zurück zum Original und Neuer Tab sowie Schaltern für die Automatik">

| Taste | |
|---|---|
| Leertaste, K | Pause |
| ← → | 5 Sekunden |
| J L | 10 Sekunden |
| ↑ ↓ | Lautstärke |
| M | Ton |
| F | Vollbild |
| P | Bild im Bild |
| 0–9 | Springen |

Das Menü öffnet sich über das Symbol in der Browserleiste. Auf YouTube, Twitch, X, Reddit, Facebook, Instagram und TikTok ist die Automatik zunächst aus.

<details>
<summary><b>Was nicht geht</b></summary>

- DRM-geschützte Streams bleiben im Original-Player.
- Playlists, die eine Seite erst im Skript zusammensetzt, werden nicht erkannt.
- Startet eine Seite ihr Video von allein, beginnt es meist stumm. Ein Klick irgendwo auf der Seite schaltet den Ton ein.
- Beim ersten Start kann es einen kurzen Aussetzer geben.

</details>

<details>
<summary><b>Für Entwickler</b></summary>

`python build.py` baut beide ZIPs nach `dist/`. Chrome und Brave können diesen Ordner auch direkt laden.

`background.js` erkennt Streams und entscheidet, `content.js` tauscht auf der Seite aus, `player.*` ist der Player, `popup.*` das Menü, `playlist.js` liest Playlists.

</details>

---

<sub>Abgespielt wird mit [hls.js](https://github.com/video-dev/hls.js) 1.7.5 (Apache-2.0). Das Video in den Bildern ist [Big Buck Bunny](https://peach.blender.org/) © Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Beispielseite und Werbung sind erfunden.</sub>
