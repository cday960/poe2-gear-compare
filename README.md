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

## Updating Path of Building

After PoB2 updates itself, quit the overlay and run `npm run sync-pob` in `app/`.
It builds and checks the new copy before switching over (`--check`, `--dry-run`, `--force`).

## Useful commands (in `app/`)

| Command | What it does |
|---|---|
| `npm start` | Build and run the overlay |
| `npm run typecheck` | TypeScript check |
| `npm run sync-pob` | Sync the PoB2 copy after a PoB update |
| `node ../pob-bridge/try.mjs ../pob-bridge/test-items/helmet.txt 5` | Compare an item from the command line |

Debug log: `%APPDATA%\poe2-gear-compare\debug.log`
