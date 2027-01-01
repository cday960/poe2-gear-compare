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
| **Ctrl+Shift+D** over an item | Price check it: opens the Price check tab on top of the game and searches for similar items. |
| **Ctrl+Shift+V** with a stash tab open | Read the special stash tab you see (Currency, Essence, Runes and so on) and add it to the Stash tab with prices. |
| **Ctrl+Shift+G** | Sync your character: reloads PoB2's latest import and shows how old it is. If it's more than 10 minutes old, press again to bring PoB2 to the front (or start it), then click **Import** there; the overlay announces the new import when it lands. |
| **Ctrl+Shift+S** | Show Settings as an overlay on top of the game; Esc, the hotkey again, or clicking the game hands focus back. Needs Windowed or Borderless mode (exclusive fullscreen minimizes when another window takes focus). |

All of them can be changed in Settings, and only work while Path of Exile 2 is the active window. Weapons and off-hand items are compared with the weapon
sets that use the same type (or every set, if none does); Settings can show every set instead.
Each set is calculated with its own passives and its own top skills. Comparing never
contacts GGG: it only reads what PoB2 imported.

## Stash

The **Stash** tab in Settings lists what's in your special stash tabs and what it goes for, most
valuable first. Open a tab in the game and press **Ctrl+Shift+V** with the mouse off its items; each
press reads the tab, or the page of a tab, that you see and shows everything in it. The window stays open while you
play, until you close it. Numbers it isn't sure about are marked red
and can be corrected.

The app takes a picture of the game when you press the key and reads it on your PC. If it can't read a tab,
it keeps that picture of the stash as `stash-last.png` in `%APPDATA%\poe2-gear-compare`, only the last one.
Prices are about what each item sells for right now, worked out from the last three full hours on the in-game
currency exchange: the average for things in demand, close to the lowest price where far more is for sale than
wanted. They come from one public file per hour, so scanning doesn't count towards the trade site's limits.

Not read yet: normal tabs, slots that take any item, waystones, tablets, and the Ritual, Trials and Wombgift pages.

## Find upgrades

The **Find upgrades** tab in Settings (also in the tray menu) searches the trade site for items
that raise your damage, effective HP or both, with choices for resistances, attributes, must-have
affixes and price. PoB scores the affixes and combinations the item type can have, then calculates
every listing found with your character.

Under "Affixes that help most", pick another combination or untick affixes, then press
**Search with these**. That helps when nothing is for sale: some affixes are rare.

**Rarity** starts at any. To compare copies of one unique, pick it under **Unique**: PoB ranks every
copy found, also those that aren't better than your item.

Weapon slots can also be searched for another item type, and every slot for one base or, for
sceptres, staves, wands and the like, for the skill the base grants. **Armour type** limits armour
to armour, evasion, energy shield or a mix of them.

**Max price** in one currency leaves out items priced in any other; that's how the trade site works.
Choose "Exalted Orbs' worth, any currency" to include them all.

It uses the trade site's own search, without logging in. That isn't an official API and could
stop working. The site names only the 50 cheapest items per search. So when it finds a lot, the app asks for better
affixes until a shortlist is left, then checks items across your whole price range (50, 100 or 200 of
them, set with the cog button, ten per request), not just the cheapest. The app stays under the site's rate limits, and sends no more than 25 requests in 5 minutes (your browser's count too), which is what any waiting
is for. It stops when the site asks it to wait.

It looks at every part of your price range first. After that, most checks go to the prices where the best upgrades
turned up, and the rest to prices nothing was seen of yet. The ranking shows up once everything is checked, or when you
press **Stop**.

Under **Must have** you can also pick a total, like total Cold Resistance: every affix that adds to it counts, so a cold affix plus a
fire and cold one can reach your minimum together.

## Price check

Hover an item and press **Ctrl+Shift+D**, or copy it in the game with Ctrl+C and use the button in the
**Price check** tab. It works for gear and jewels.

A search for all of a good item's affixes finds nothing. So the app searches in steps, from the same item to anything
like it, and stops where 10 to 50 are for sale. The most unusual affixes are kept the longest. **Closer** and
**Wider** go a step further. Copies of a unique only differ in their rolls, so it looks for ones that rolled at least as
well as yours first. Tick **Must** or **Nice** for each affix, or neither to ignore
it, and type a minimum or maximum if you like. The grey number is what the app asks for by itself.
**Search** becomes **Refresh** when nothing changed, to see what's for sale now.

**Add a stat** searches for anything else the trade site knows: its pseudo totals, like total maximum Life, or a stat from
**any source**. A Gold Amulet's rarity from any source, for example, also finds other amulets with rarity as an affix. An added stat
takes the place of the affix it covers.

The results show how alike each one is and what's different. The price is a range
(*d* is divine, *ex* exalted, *c* chaos; **Settings > Options** can show pictures instead). Below 0.85 divine
it's in exalted or chaos, whichever the listings use more. Point at it to see it in all three, and where it comes from:

- It goes up to the cheapest one that's at least as good as yours. When there's none, it shows "4+", with a guess
  from how much the better ones cost.
- It starts where weaker or different ones usually are.

Listings that cost far less than others that are no better are marked with a red price: bait, a mistake or a bargain. A tick box decides whether they
count. These are asking prices, not sales, so take the estimate as a starting point.

It shares the trade site search and its limits with Find upgrades. Exchange rates come from the game's hourly
currency exchange data. Currency pictures, if you turn them on, come from poe2db.tw too (each fetched once, then kept). How rare affixes are is estimated by [poe2db.tw](https://poe2db.tw/us/Modifiers);
`node tools/affix-weights.mjs` fetches those again after a new league.

## Trade site addon (Firefox, Chrome)

**addon/** puts a **Compare** button on each listing at pathofexile.com/trade2 and
pathofexile2.com/trade, beside "Teleport to Hideout". It shows the same comparison as the
in-game popup, under the item. The overlay app must be running.

1. Load it, and a setup page opens:
   - **Firefox:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary
     Add-on…** and pick `addon/manifest.json`.
   - **Chrome:** run `node tools/chrome-addon.mjs`, open `chrome://extensions`, switch on
     **Developer mode**, click **Load unpacked** and pick `app/dist/chrome-addon`. (Or extract
     the release's chrome-addon zip and pick its folder.) Reload trade pages that were open.
2. In the app's Settings, under **Trade site addon**, tick the box and click **Pair addon**.
3. Type the 6-digit code into the setup page.

If a new version of the addon supports another site, Firefox withholds access to it: the setup
page opens again, and **Allow access** fixes it.

Chrome keeps the addon as long as its folder stays where it is. Both browsers run the same code;
`tools/chrome-addon.mjs` only changes the manifest.

A temporary addon is removed when Firefox closes. To install it permanently (or share it),
Mozilla has to sign it: zip the *contents* of `addon/` and upload it at
<https://addons.mozilla.org/developers/> ("On your own" keeps it unlisted).

The addon reads only the listing shown on the page, when you click, and sends no requests
to the trade site. The app listens on `127.0.0.1:47821` only while the option is on, and
answers only paired browser extensions.

This product isn't affiliated with or endorsed by Grinding Gear Games in any way.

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
| `PoE2-Gear-Compare-<version>-firefox-addon.zip` | the trade site addon for Firefox (unsigned) |
| `PoE2-Gear-Compare-<version>-chrome-addon.zip` | the same for Chrome (a folder for **Load unpacked**) |
| `SHA256SUMS.txt` | checksums |
| `RELEASE_NOTES.md` | text for the GitHub release (install steps, hotkeys, changes since the last tag) |

The build carries its own copy of PoB2 with the passive-tree images left out (~58 MB
instead of ~450 MB; the headless engine never draws them), plus `How to use.txt` and
third-party notices. It contains no personal data: each user's character comes from their
own PoB2 import. Bump `version` in `app/package.json` and
`addon/manifest.json` (they must match) before each new release.

## Restarting after code changes

Tray menu or Settings → App:
- **Rebuild & restart** (when run with `npm start`) recompiles the TypeScript and restarts.
  If the build fails, the running copy keeps going and shows the error.
  Changes to `bridge.lua` are picked up by any restart.
- **Restart** (in the exe) just restarts; code changes need a new `npm run dist`.

## Updating Path of Building

The overlay calculates with its own copy of PoB2. When your installed PoB2 is newer, Settings
shows an **Update to …** button: it stops the engine, builds and checks a new copy, switches
over and reloads your character. If the check fails, the old copy stays in use.

The exe keeps its updated copy in `%APPDATA%\poe2-gear-compare\engine`; from source it goes
into `vendor/`. The one thing it downloads is two small headless stubs from PoB's GitHub.

`npm run sync-pob` in `app/` does the same from the command line, with the overlay closed
(`--check`, `--dry-run`, `--force`).

## Useful commands (in `app/`)

| Command | What it does |
|---|---|
| `npm start` | Build and run the overlay |
| `npm run typecheck` | TypeScript check |
| `npm run sync-pob` | Sync the PoB2 copy after a PoB update |
| `node ../tools/addon-test/run.mjs` | Test the addon in a throwaway Firefox (`--chrome`: Chrome) with a mock trade page (build first) |
| `node ../tools/upgrade-test/run.mjs` | Test Find upgrades against a mock trade site (`--defence`: armour and jewellery, `--sceptre`: item types and bases) or the price check (`--price`) |
| `node ../pob-bridge/test-pricing.mjs` | Test how the price check reads items |
| `node ../pob-bridge/test-sceptres.mjs` | Test granted skills and bases against really equipping them |
| `node ../pob-bridge/test-sceptre-shield.mjs` | Test that previewing gear keeps the shield next to a sceptre. Two checks fail until PoB fixes [issue 3101](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/issues/3101) |
| `node ../tools/upgrade-test/limits.mjs` | Test the rate limiter |
| `TEST_CHARACTER=<file>` | Before any of the tests that calculate: use this PoB2 import instead of the last one |
| `npm run dist` | Build the exe (folder) into `release/` |
| `node ../pob-bridge/try.mjs ../pob-bridge/test-items/helmet.txt 5` | Compare an item from the command line |

Debug log: `%APPDATA%\poe2-gear-compare\debug.log`
