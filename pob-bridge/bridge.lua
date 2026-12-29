-- pob-bridge: runs Path of Building (PoE2) headless and answers JSON-lines requests.
--
-- Launch with the working directory set to the PoB2 source folder (vendor/pob2):
--   ..\runtime\luajit.exe ..\..\pob-bridge\bridge.lua
--
-- Protocol: one JSON object per line on stdin, one JSON object per line on stdout.
--   {"id":1,"cmd":"ping"}
--   {"id":2,"cmd":"load","path":"C:/.../poe_api_response.json"}
--   {"id":3,"cmd":"skills"}
--   {"id":4,"cmd":"compare","itemText":"Item Class: ...","skills":[1,3],"autoSkills":false,"weaponSets":"match"}
--     weaponSets: "match" = the sets already holding this weapon type (all, if none do); "all" = every set in use
--     autoSkills: the user picked no skills, so each weapon set shows its own top 3
-- Every response echoes "id" and has "ok" (true/false); failures carry "error".
-- Anything PoB itself prints goes to stderr so stdout stays pure protocol.

local protoOut = io.stdout
local function log(...)
	local parts = {}
	for i = 1, select("#", ...) do parts[#parts + 1] = tostring(select(i, ...)) end
	io.stderr:write(table.concat(parts, "\t"), "\n")
end
print = log

-- Use only our own search paths: a system-wide LUA_PATH / LUA_CPATH (set by
-- Lua installers) must never decide which modules PoB loads.
local exeDir = (arg and arg[-1] or ""):match("^(.*)[/\\]") or "."
package.path = "./?.lua;./?/init.lua;lua/?.lua;lua/?/init.lua"
package.cpath = exeDir .. "\\?.dll"

-- HeadlessWrapper waits for Enter on a startup error; never block on stdin here.
local realRead = io.read
io.read = function() return nil end
dofile("HeadlessWrapper.lua")
io.read = realRead
ConPrintf = function(fmt, ...) log(string.format(fmt, ...)) end

local dkjson = require "dkjson"

if __mainObject__.promptMsg or not build then
	local msg = tostring(__mainObject__.promptMsg or "PoB failed to start")
	msg = msg:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", "")
	io.stdout:write(dkjson.encode({ event = "fatal", error = msg }), "\n")
	io.stdout:flush()
	os.exit(1)
end

-- ---------------------------------------------------------------------------
-- State
-- ---------------------------------------------------------------------------
local calcFunc, calcBase      -- PoB's misc calculator for the loaded build
local skillBase = {}          -- [skill key, plus "@set" if one was asked for] = base output for that skill
local setBase = {}            -- [weaponSet] = base output with that weapon set active
local loaded = false

-- Stats reported for every comparison, in display order.
local CORE_STATS = {
	{ key = "Life",            label = "Life" },
	{ key = "EnergyShield",    label = "Energy Shield" },
	{ key = "Mana",            label = "Mana" },
	{ key = "Spirit",          label = "Spirit" },
	{ key = "Str",             label = "Strength" },
	{ key = "Dex",             label = "Dexterity" },
	{ key = "Int",             label = "Intelligence" },
	{ key = "FireResist",      label = "Fire Res" },
	{ key = "ColdResist",      label = "Cold Res" },
	{ key = "LightningResist", label = "Lightning Res" },
	{ key = "ChaosResist",     label = "Chaos Res" },
	{ key = "Armour",          label = "Armour" },
	{ key = "Evasion",         label = "Evasion" },
	{ key = "TotalEHP",        label = "Effective HP" },
}

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
local function stripColors(s)
	return (s:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", ""))
end

local function skillDPS(output)
	if not output then return 0 end
	local dps = output.CombinedDPS or output.TotalDPS or 0
	if dps == 0 and output.Minion then
		dps = output.Minion.CombinedDPS or output.Minion.TotalDPS or 0
	end
	return dps
end

local function socketGroups()
	return build.skillsTab.socketGroupList
end

local function groupLabel(group, index)
	local label = group.displayLabel or group.label
	if (not label or label == "") and group.displaySkillList and group.displaySkillList[1] then
		local eff = group.displaySkillList[1].activeEffect
		label = eff and eff.grantedEffect and eff.grantedEffect.name
	end
	return label or ("Skill group " .. index)
end

local function hasActiveSkill(group)
	return group.displaySkillList and #group.displaySkillList > 0
end

-- Current resistances, as the character sheet shows them: capped value and uncapped total.
local function currentResists()
	local o = build.calcsTab.mainOutput or {}
	local r = {}
	for _, el in ipairs({ "Fire", "Cold", "Lightning", "Chaos" }) do
		r[el:lower()] = { value = o[el .. "Resist"] or 0, total = o[el .. "ResistTotal"] or o[el .. "Resist"] or 0 }
	end
	return r
end

local function effectivePenalty()
	return build.configTab.input.resistancePenalty or -60
end

-- Apply overlay-side config overrides. resistancePenalty = nil keeps PoB's own estimate.
local pobPenaltyEstimate
local function applyConfig(cfg)
	cfg = cfg or {}
	local input = build.configTab.input
	if pobPenaltyEstimate == nil then pobPenaltyEstimate = input.resistancePenalty or -60 end
	if type(cfg.resistancePenalty) == "number" then
		input.resistancePenalty = cfg.resistancePenalty
	else
		input.resistancePenalty = pobPenaltyEstimate
	end
	build.configTab:BuildModList()
	build.buildFlag = true
	runCallback("OnFrame")
end

local function refreshCalculator()
	calcFunc, calcBase = build.calcsTab:GetMiscCalculator()
	skillBase = {}
	setBase = {}
end

-- ---------------------------------------------------------------------------
-- Trackable skill entries: every active skill in a group, times each of its stat sets
-- (e.g. Fragmentation Rounds "Projectile" vs "Vs Frozen"). Key: "group:skill:statSet".
-- ---------------------------------------------------------------------------
local function entryKey(i, j, k) return i .. ":" .. j .. ":" .. k end

local function parseKey(key)
	if type(key) == "number" then return key end -- legacy: whole group, default selection
	local i, j, k = tostring(key):match("^(%d+):(%d+):(%d+)$")
	return tonumber(i), tonumber(j), tonumber(k)
end

local function statSetsOf(activeSkill)
	local ge = activeSkill.activeEffect.grantedEffect
	return ge.statSets or { { label = ge.name } }
end

local function selectedStatSet(activeSkill)
	local ae = activeSkill.activeEffect
	local sel = ae.srcInstance and ae.srcInstance.statSet
	return (sel and sel[ae.grantedEffect.id]) or (ae.statSet and ae.statSet.index) or 1
end

-- Run fn with group i's main active skill set to j and that skill's stat set set to k,
-- restoring PoB's own selection afterwards. j/k nil = keep PoB's selection.
local function withEntry(i, j, k, fn)
	local group = socketGroups()[i]
	local savedMain, savedGroupMain = group.mainActiveSkill, build.mainSocketGroup
	local inst, savedSet
	if j then
		local as = group.displaySkillList[j]
		group.mainActiveSkill = j
		if k and as then
			inst = as.activeEffect.srcInstance
			if inst then
				savedSet = inst.statSet
				local copy = {}
				for kk, vv in pairs(savedSet or {}) do copy[kk] = vv end
				copy[as.activeEffect.grantedEffect.id] = k
				inst.statSet = copy
			end
		end
	end
	local ok, result = pcall(fn)
	group.mainActiveSkill = savedMain
	build.mainSocketGroup = savedGroupMain
	if inst then inst.statSet = savedSet end
	if not ok then error(result, 0) end
	return result
end

local function calcEntry(key, override)
	local i, j, k = parseKey(key)
	local o = override or {}
	o.mainSocketGroup = i
	if not o.weaponSet then return withEntry(i, j, k, function() return calcFunc(o) end) end
	-- PoB can fail on a skill in a weapon set it can't be used in (e.g. a talisman's summon in a
	-- sword set). It does nothing there, so report no DPS rather than failing the comparison.
	local ok, result = pcall(withEntry, i, j, k, function() return calcFunc(o) end)
	if ok then return result end
	log("skill " .. tostring(key) .. " skipped in weapon set " .. o.weaponSet .. ": " .. tostring(result))
	return {}
end

-- Base output for one entry; cached until the build changes. Without a weapon set, PoB uses
-- one the skill is assigned to.
local function baseForEntry(key, set)
	local id = set and (key .. "@" .. set) or key
	if not skillBase[id] then skillBase[id] = calcEntry(key, { weaponSet = set }) end
	return skillBase[id]
end

-- All entries, in skill-tab order.
local function listEntries()
	local list = {}
	for i, group in ipairs(socketGroups()) do
		if hasActiveSkill(group) then
			local gLabel = groupLabel(group, i)
			local multiSkill = #group.displaySkillList > 1
			for j, as in ipairs(group.displaySkillList) do
				local sets = statSetsOf(as)
				local isMainSkill = (j == (group.mainActiveSkill or 1))
				for k, ss in ipairs(sets) do
					local name = as.activeEffect.grantedEffect.name
					-- A skill granted inside another skill's group (Cast on Critical → Thunderstorm,
					-- Entangle → Accelerated Growth) is named after its parent, so labels stay unique.
					if multiSkill and j > 1 then
						name = name .. " (" .. group.displaySkillList[1].activeEffect.grantedEffect.name .. ")"
					end
					local label
					if not multiSkill and #sets == 1 then
						label = gLabel -- unchanged name for simple skills
					elseif #sets > 1 then
						label = name .. ": " .. tostring(ss.label or ("set " .. k))
					else
						label = name
					end
					list[#list + 1] = {
						key = entryKey(i, j, k),
						label = label,
						groupLabel = gLabel,
						isDefault = isMainSkill and k == selectedStatSet(as),
						i = i,
					}
				end
			end
		end
	end
	return list
end

-- A tooltip stand-in that records the lines PoB would draw.
local function captureTooltip()
	local lines = {}
	return {
		lines = lines,
		AddLine = function(self, _, text) lines[#lines + 1] = text end,
		AddSeparator = function() end,
	}
end

local function compareLines(before, after)
	local tip = captureTooltip()
	build:AddStatComparesToTooltip(tip, before, after, "")
	local result = {}
	for _, raw in ipairs(tip.lines) do
		local text = stripColors(raw)
		if text ~= "" then
			local positive = raw:find(colorCodes.POSITIVE, 1, true) == 1
			result[#result + 1] = { text = text, positive = positive }
		end
	end
	return result
end

-- ---------------------------------------------------------------------------
-- Weapon sets
-- ---------------------------------------------------------------------------
local AUTO_SKILLS = 3

local function setItems(set)
	local itemsTab = build.itemsTab
	local found = {}
	for _, hand in ipairs({ "Weapon 1", "Weapon 2" }) do
		local slot = itemsTab.slots[weaponSetSlotName(hand, set)]
		found[#found + 1] = slot and itemsTab.items[slot.selItemId]
	end
	return found
end

-- PoB calls caster staves and quarterstaves both "Staff"; only the subtype differs.
local function sameWeaponType(a, b)
	return a.type == b.type and (a.base.subType == "Warstaff") == (b.base.subType == "Warstaff")
end

-- The sets to compare a weapon or off-hand item with, and whether the character uses several.
local function weaponSetsFor(item, mode, activeSet)
	local used, matching = {}, {}
	for set = 1, build.itemsTab:GetWeaponSetCount() do
		local items = setItems(set)
		if #items > 0 or set == activeSet then
			used[#used + 1] = set
			for _, other in ipairs(items) do
				if sameWeaponType(item, other) then
					matching[#matching + 1] = set
					break
				end
			end
		end
	end
	local chosen = {}
	for _, set in ipairs((mode ~= "all" and #matching > 0) and matching or used) do chosen[set] = true end
	return chosen, #used > 1
end

-- Pasting copies runes from the weapon being replaced, but PoB takes them from the active set.
-- For another set, repeat its paste (CreateDisplayItemFromRaw) with that set's own weapon.
local function pasteForSlot(raw, slotName)
	local item = new("Item"):Item(raw)
	build.itemsTab:CopyAnointsAndAugments(item, main.migrateAugments, false, slotName)
	item:NormaliseQuality()
	item:BuildModList()
	return item
end

-- The highest-DPS skills in one weapon set; if none works there yet, the best with the new item.
local function topSkills(entries, set, override)
	local function best(dpsOf)
		local list = {}
		for _, e in ipairs(entries) do
			local dps = dpsOf(e.key)
			if dps > 0 then list[#list + 1] = { key = e.key, dps = dps, order = #list } end
		end
		table.sort(list, function(a, b)
			if a.dps ~= b.dps then return a.dps > b.dps end
			return a.order < b.order
		end)
		local keys = {}
		for i = 1, math.min(AUTO_SKILLS, #list) do keys[i] = list[i].key end
		return keys
	end
	local keys = best(function(key) return skillDPS(baseForEntry(key, set)) end)
	if #keys > 0 then return keys end
	return best(function(key) return skillDPS(calcEntry(key, override())) end)
end

-- ---------------------------------------------------------------------------
-- Commands
-- ---------------------------------------------------------------------------
local commands = {}

function commands.ping()
	return { pong = true }
end

function commands.load(req)
	local body = req.json
	if not body then
		local f, err = io.open(req.path, "rb")
		if not f then error("cannot open " .. tostring(req.path) .. ": " .. tostring(err), 0) end
		body = f:read("*a")
		f:close()
	end
	local data = dkjson.decode(body)
	if type(data) ~= "table" then error("file is not valid JSON", 0) end
	local char = data.character or data
	if not char.equipment or not char.passives then
		error("JSON has no character equipment/passives (was the last PoB download a character list?)", 0)
	end

	newBuild()
	-- Tree first, and a frame to calculate it: PoB only allows a two-hander in the off-hand
	-- once it knows about Giant's Blood, and leaves the slot empty otherwise.
	build.importTab:ImportPassiveTreeAndJewels(char)
	runCallback("OnFrame")
	build.importTab:ImportItemsAndSkills(char)
	-- PoB only picks a main skill if there were none before, but the tree may have granted some.
	build.mainSocketGroup = build.importTab:GuessMainSocketGroup()
	runCallback("OnFrame")
	pobPenaltyEstimate = nil
	applyConfig(req.config)
	refreshCalculator()
	loaded = true

	-- The API's class field is an internal id (e.g. "Druid1"); PoB's tree knows the real names.
	local spec = build.spec
	local className = spec and ((spec.curAscendClassName ~= "None" and spec.curAscendClassName) or spec.curClassName) or char.class
	return {
		character = { name = char.name, class = className, level = char.level, league = char.league },
		skills = commands.skills().skills,
		defence = commands.defence().defence,
	}
end

-- Change overlay config (e.g. {"resistancePenalty": -15}) without re-importing.
function commands.config(req)
	if not loaded then error("no character loaded", 0) end
	applyConfig(req.config)
	refreshCalculator()
	return { skills = commands.skills().skills, defence = commands.defence().defence }
end

function commands.defence()
	if not loaded then error("no character loaded", 0) end
	return {
		defence = {
			resists = currentResists(),
			penalty = effectivePenalty(),
			pobPenalty = pobPenaltyEstimate,
		},
	}
end

function commands.skills()
	if not loaded then error("no character loaded", 0) end
	local list = {}
	for _, e in ipairs(listEntries()) do
		local group = socketGroups()[e.i]
		list[#list + 1] = {
			key = e.key,
			index = e.i,
			label = e.label,
			groupLabel = e.groupLabel,
			isDefault = e.isDefault,
			enabled = group.enabled ~= false,
			isMain = (e.i == build.mainSocketGroup) and e.isDefault,
			dps = skillDPS(baseForEntry(e.key)),
		}
	end
	return { skills = list }
end

function commands.compare(req)
	if not loaded then error("no character loaded", 0) end
	if type(req.itemText) ~= "string" or req.itemText == "" then error("itemText is required", 0) end

	-- Same path PoB uses for Ctrl+V into the Items tab.
	local itemsTab = build.itemsTab
	itemsTab.displayItem = nil
	local raw = req.itemText:gsub("\r\n", "\n")
	itemsTab:CreateDisplayItemFromRaw(raw, true)
	local item = itemsTab.displayItem
	if not item or not item.base then error("PoB could not parse this item", 0) end

	local wanted = req.skills
	if type(wanted) ~= "table" or #wanted == 0 then wanted = { build.mainSocketGroup } end
	local entries, labels = listEntries(), {}
	for _, e in ipairs(entries) do labels[e.key] = e.label end

	itemsTab:UpdateSockets()
	local savedMain = build.mainSocketGroup
	local activeSet = build.calcsTab.mainEnv and build.calcsTab.mainEnv.weaponSet or itemsTab.activeItemSet.weaponSet
	local chosenSets, severalSets = weaponSetsFor(item, req.weaponSets, activeSet)
	local slots = {}
	for slotName, slot in pairs(itemsTab.slots) do
		-- Weapon sets are compared one by one. Sockets inside weapons still follow the active set.
		local base = baseWeaponSlotName(slotName)
		local set = slot.weaponSet and (base == "Weapon 1" or base == "Weapon 2") and slot.weaponSet or nil
		local wantedSet = set and chosenSets[set] or not set and (not slot.weaponSet or slot.weaponSet == activeSet)
		if wantedSet and itemsTab:IsItemValidForSlot(item, slotName) and not slot.inactive
			and (slot.weaponSet or slot.shown()) then
			local selItem = itemsTab.items[slot.selItemId]
			local newItem = set and set ~= activeSet and pasteForSlot(raw, slotName) or item
			local function override() return { repSlotName = slotName, repItem = newItem, weaponSet = set } end

			local mainBase = calcBase
			if set and set ~= activeSet then
				setBase[set] = setBase[set] or calcFunc({ weaponSet = set })
				mainBase = setBase[set]
			end
			local mainOut = calcFunc(override())
			local core = {}
			for _, s in ipairs(CORE_STATS) do
				local before, after = mainBase[s.key] or 0, mainOut[s.key] or 0
				core[#core + 1] = { key = s.key, label = s.label, before = before, after = after }
			end

			local skills, first = {}, nil
			local function addSkills(keys)
				for _, key in ipairs(keys) do
					local i = parseKey(key)
					local group = i and socketGroups()[i]
					if group and hasActiveSkill(group) then
						local before, after = baseForEntry(key, set), calcEntry(key, override())
						-- A skill that does nothing in this weapon set, before or after, is noise there.
						if not set or skillDPS(before) > 0 or skillDPS(after) > 0 then
							first = first or { before = before, after = after }
							skills[#skills + 1] = {
								key = tostring(key),
								index = i,
								label = labels[key] or groupLabel(group, i),
								before = skillDPS(before),
								after = skillDPS(after),
							}
						end
					end
				end
			end
			if not (set and req.autoSkills) then addSkills(wanted) end
			if set and #skills == 0 then addSkills(topSkills(entries, set, override)) end
			build.mainSocketGroup = savedMain

			-- PoB's main skill may not work in another set, so its full list uses a skill that does.
			local lines
			if set and set ~= activeSet and first then lines = compareLines(first.before, first.after)
			else lines = compareLines(mainBase, mainOut) end

			slots[#slots + 1] = {
				slot = slotName,
				label = set and severalSets and ("%s (Set %d)"):format(base, set) or slot.label or slotName,
				weaponSet = set,
				replacing = selItem and { name = selItem.name, rarity = selItem.rarity } or nil,
				core = core,
				skills = skills,
				pobLines = lines,
			}
		end
	end
	table.sort(slots, function(a, b)
		if a.weaponSet ~= b.weaponSet then return (a.weaponSet or 0) < (b.weaponSet or 0) end
		return a.slot < b.slot
	end)

	return {
		item = { name = item.name, base = item.baseName, rarity = item.rarity, type = item.type },
		slots = slots,
	}
end

-- ---------------------------------------------------------------------------
-- Upgrade finder (upgrades.lua, next to this file)
-- ---------------------------------------------------------------------------
local upgradeContext = {
	json = dkjson,
	coreStats = CORE_STATS,
	baseWeaponSlotName = baseWeaponSlotName,
	parseKey = parseKey,
	socketGroups = socketGroups,
	hasActiveSkill = hasActiveSkill,
	listEntries = listEntries,
	skillDPS = skillDPS,
	baseForEntry = baseForEntry,
	calcEntry = calcEntry,
	topSkills = topSkills,
	pasteForSlot = pasteForSlot,
	calc = function(override) return calcFunc(override) end,
	requireLoaded = function() if not loaded then error("no character loaded", 0) end end,
}
upgradeContext.dir = arg[0]:match("^(.*[/\\])") or ""
dofile(upgradeContext.dir .. "upgrades.lua")(commands, upgradeContext)
dofile(upgradeContext.dir .. "pricing.lua")(commands, upgradeContext)
do
	-- A plan in progress is about the old character.
	for _, name in ipairs({ "load", "config" }) do
		local run = commands[name]
		commands[name] = function(req)
			upgradeContext.characterChanged()
			return run(req)
		end
	end
end

-- ---------------------------------------------------------------------------
-- Main loop
-- ---------------------------------------------------------------------------
local function send(tbl)
	protoOut:write(dkjson.encode(tbl), "\n")
	protoOut:flush()
end

send({ event = "ready", version = launch.versionNumber })

for line in io.stdin:lines() do
	if line:match("%S") then
		local req = dkjson.decode(line)
		local id = type(req) == "table" and req.id or nil
		local handler = type(req) == "table" and commands[req.cmd]
		if not handler then
			send({ id = id, ok = false, error = "unknown command" })
		else
			local t0 = os.clock()
			local okCall, result = xpcall(handler, debug.traceback, req)
			if okCall then
				result.id, result.ok = id, true
				result.ms = math.floor((os.clock() - t0) * 1000 + 0.5)
				send(result)
			else
				log(result)
				send({ id = id, ok = false, error = (tostring(result):match("^[^\n]*")) })
			end
		end
	end
end
