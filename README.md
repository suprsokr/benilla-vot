# benilla Valley of Trials

A self-contained browser playtest of the Orc starting zone.

- Play: https://suprsokr.github.io/benilla-vot/
- Latest release: https://github.com/suprsokr/benilla-vot/releases/tag/v0.1.1

The page runs the game client and the vmangos server entirely in the browser, with the pruned 1.12.1 data and web assets delivered as static files. A small service worker supplies the COOP/COEP headers needed for SharedArrayBuffer and in-page audio on GitHub Pages.

## Play

Requires a desktop browser with WebGPU. Tested with current Chrome.

1. Open the Play URL.
2. On the first load, the page registers the isolation service worker and reloads once. After that it boots normally.
3. Create an Orc character and enter the world.

The roster starts empty. Character and world state persist in IndexedDB and localStorage for the current browser origin. To reset, clear site data for the page, or append `?resetDb=1`.

Included:

- Single-player Orc Valley of Trials and Durotar terrain, with Orc-only character creation, quests, combat, death, ghost flow, and the valley script set.
- Orc racial abilities including Blood Fury, with its attack power buff, healing reduction, visual effect, icons, and cast sound.
- Character, world, position, and keybinding persistence.
- No login screen, no account server, and no multiplayer client code.

## Downloads

The latest release has:

- `benilla-vot-singleplayer-0.1.1.zip`: complete static site for offline use or another static host.
- `benilla-vot-singleplayer-0.1.1.zip.sha256`: SHA-256 checksum.

## Requirements

A browser with WebGPU and service worker support. Serve the files over HTTPS or localhost so the service worker can register.

## Legal

This is a fan project and is not affiliated with or endorsed by Blizzard Entertainment. World of Warcraft assets and game data belong to Blizzard Entertainment. Use the assets only if you own a legal copy of the 1.12.1 client. The client is based on benilla (MIT/Apache-2.0); the server is based on vmangos (GPLv2).
