# benilla Valley of Trials v0.1.1

Single-player browser playtest of the Orc starting zone. This release fixes the login effect visual and the Orc racial Blood Fury.

## Fixed

- Restored the login effect assets in the game archive: `Particles\LoginFX.m2`, `Particles\Gradient64b.blp`, and `Creature\FireElemental\Ember.blp`. Spell 836 `LOGINEFFECT` uses spell visual 69, whose cast kit 127 references `Particles\LoginFX.mdl`. The client resolves that to `Particles\LoginFX.m2`. Because the file was missing, the model loader substituted `Spells\ErrorCube.mdx` until the login effect ended, which appeared as a white and blue box at the player's feet. The effect now renders with its real model and textures.
- Fixed Blood Fury (spell 20572). Restored the triggered spells 23230 (healing reduction) and 23234 (attack power buff) in both the server spell data and the client spell tables, plus the missing Blood Fury icons, models, textures, and cast sound. Casting now shows the Blood Fury visual, adds the buff and debuff icons with their tooltips, increases melee attack power by 25 percent, and applies the healing reduction.
- Game archive size is 14,134,882 bytes with sha256 `2c50bd3f4a9b19dc1f76f3cf72d4e3e1e6546a300f7365530e2802f5e9cb558d`.

## Included

- benilla wasm client running in WebGPU with vmangos wasm in the same page.
- Valley of Trials and Durotar assets packed into a pruned 1.12.1 archive.
- Orc character creation, quests, combat, death and ghost flow, and the complete Valley of Trials script set.
- Orc-only, Valley of Trials bounds, no chests, no Kolkar, no gathering nodes, and no over-level non-guard spawns.
- IndexedDB persistence for characters, world state, position, and keybindings.
- Audio playback through SharedArrayBuffer and AudioWorklet.
- First load has an empty roster; no test character is shipped.
- GitHub Pages friendly: relative asset paths and a service worker that supplies COOP/COEP headers on static hosting.

## Not included

- Multiplayer mode, real login UI, WebSocket relay, and hosted authentication are not part of this single-player deployment.

## Downloads

- `benilla-vot-singleplayer-0.1.1.zip`: complete static site for offline or other static hosting.
- `benilla-vot-singleplayer-0.1.1.zip.sha256`: SHA-256 checksum for the zip.

## Requirements

- Desktop browser with WebGPU and service worker support. Tested with Chrome.
- HTTPS or localhost so the service worker can register. GitHub Pages provides HTTPS.

## Attribution

Not affiliated with Blizzard Entertainment. World of Warcraft data belongs to Blizzard Entertainment. Client based on benilla; server based on vmangos.
