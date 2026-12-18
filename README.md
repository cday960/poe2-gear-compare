# PoE2 Gear Compare

A Windows overlay for Path of Exile 2. Hover an item, press **Ctrl+G**, and see how it
compares to what you have equipped: DPS change for the skills you pick, plus life, mana,
energy shield, attributes and resistances. The numbers come from Path of Building 2's own
calculation engine, run headless.

## How it works

- **Character data** comes from the file PoB2 writes whenever you import your character
  (`%APPDATA%\Path of Building Community (PoE2)\poe_api_response.json`). Import in PoB2 and
  the overlay picks it up automatically.
- **pob-bridge/bridge.lua** runs PoB2 headless and answers JSON requests over stdin/stdout.
- **app/** is the Electron overlay: hotkey, item copy (simulated Ctrl+C), popup and settings.
- **vendor/** (not tracked) holds a copy of PoB2's Lua source and its runtime DLLs.

## Hotkeys

| Hotkey | What it does |
|---|---|
| **Ctrl+G** over an item | Compare it with what you have equipped. Press again for PoB's full stat list. Hold Ctrl to drag the popup. |
| **Ctrl+Shift+G** | Sync your character: reloads PoB2's latest import and shows how old it is. If it's more than 10 minutes old, press again to bring PoB2 to the front (or start it), then click **Import** there; the overlay announces the new import when it lands. |
| **Ctrl+Shift+S** | Show Settings as an overlay on top of the game; Esc, the hotkey again, or clicking the game hands focus back. Needs Windowed or Borderless mode (exclusive fullscreen minimizes when another window takes focus). |

Both can be changed in Settings. The overlay never talks to GGG itself: it only reads what
PoB2 imported.

## Setup (fresh clone)

Needs Windows, Node.js, LuaJIT and an installed Path of Building 2.

```powershell
winget install --id OpenJS.NodeJS.LTS -e
winget install --id DEVCOM.LuaJIT -e
cd app
npm install
npm run sync-pob      # copies PoB2 into vendor/ and prepares the runtime
npm start
```

## Building the exe

In `app/`:

```powershell
npm run dist      # quick local build -> app/release/<version>/win-unpacked/
npm run release   # shareable release -> app/release/<version>/
```

`npm run release` needs a clean commit (or `-- --allow-dirty`) and produces:

| File | For |
|---|---|
| `PoE2-Gear-Compare-<version>-Setup.exe` | installer (recommended for friends) |
| `PoE2-Gear-Compare-<version>-portable.zip` | extract and run, no install |
| `SHA256SUMS.txt` | checksums |
| `RELEASE_NOTES.md` | text for the GitHub release (install steps, hotkeys, changes since the last tag) |

The build carries its own copy of PoB2 with the passive-tree images left out (~58 MB
instead of ~450 MB; the headless engine never draws them), plus `How to use.txt` and
third-party notices. It contains no personal data: each user's character comes from their
own PoB2 import. Bump `version` in `app/package.json` before each new release.

## Restarting after code changes

Tray menu or Settings → App:
- **Rebuild & restart** (when run with `npm start`) recompiles the TypeScript and restarts.
  If the build fails, the running copy keeps going and shows the error.
  Changes to `bridge.lua` are picked up by any restart.
- **Restart** (in the exe) just restarts; code changes need a new `npm run dist`.

## Updating Path of Building

After PoB2 updates itself, quit the overlay and run `npm run sync-pob` in `app/`.
It builds and checks the new copy before switching over (`--check`, `--dry-run`, `--force`).

## Useful commands (in `app/`)

| Command | What it does |
|---|---|
| `npm start` | Build and run the overlay |
| `npm run typecheck` | TypeScript check |
| `npm run sync-pob` | Sync the PoB2 copy after a PoB update |
| `npm run dist` | Build the exe (folder) into `release/` |
| `node ../pob-bridge/try.mjs ../pob-bridge/test-items/helmet.txt 5` | Compare an item from the command line |

Debug log: `%APPDATA%\poe2-gear-compare\debug.log`
