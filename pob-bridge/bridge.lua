-- pob-bridge: runs Path of Building (PoE2) headless and answers JSON-lines requests.
--
-- Launch with the working directory set to the PoB2 source folder (vendor/pob2):
--   ..\runtime\luajit.exe ..\..\pob-bridge\bridge.lua
--
-- Protocol: one JSON object per line on stdin, one JSON object per line on stdout.
--   {"id":1,"cmd":"ping"}
--   {"id":2,"cmd":"load","path":"C:/.../poe_api_response.json"}
--   {"id":3,"cmd":"skills"}
--   {"id":4,"cmd":"compare","itemText":"Item Class: ...","skills":[1,3]}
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
local skillBase = {}          -- [socketGroupIndex] = base output for that skill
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
end

-- Base output for one socket group; cached until the build changes.
local function baseForSkill(index)
	if not skillBase[index] then
		local savedMain = build.mainSocketGroup
		skillBase[index] = calcFunc({ mainSocketGroup = index })
		build.mainSocketGroup = savedMain
	end
	return skillBase[index]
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

local function compareLines(output)
	local tip = captureTooltip()
	build:AddStatComparesToTooltip(tip, calcBase, output, "")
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
		if not f then error("cannot open " .. tostring(req.path) .. ": " .. tostring(err)) end
		body = f:read("*a")
		f:close()
	end
	local data = dkjson.decode(body)
	if type(data) ~= "table" then error("file is not valid JSON") end
	local char = data.character or data
	if not char.equipment or not char.passives then
		error("JSON has no character equipment/passives (was the last PoB download a character list?)")
	end

	newBuild()
	build.importTab:ImportItemsAndSkills(char)
	build.importTab:ImportPassiveTreeAndJewels(char)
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
	if not loaded then error("no character loaded") end
	applyConfig(req.config)
	refreshCalculator()
	return { skills = commands.skills().skills, defence = commands.defence().defence }
end

function commands.defence()
	if not loaded then error("no character loaded") end
	return {
		defence = {
			resists = currentResists(),
			penalty = effectivePenalty(),
			pobPenalty = pobPenaltyEstimate,
		},
	}
end

function commands.skills()
	if not loaded then error("no character loaded") end
	local list = {}
	for i, group in ipairs(socketGroups()) do
		if hasActiveSkill(group) then
			list[#list + 1] = {
				index = i,
				label = groupLabel(group, i),
				enabled = group.enabled ~= false,
				isMain = (i == build.mainSocketGroup),
				dps = skillDPS(baseForSkill(i)),
			}
		end
	end
	return { skills = list }
end

function commands.compare(req)
	if not loaded then error("no character loaded") end
	if type(req.itemText) ~= "string" or req.itemText == "" then error("itemText is required") end

	-- Same path PoB uses for Ctrl+V into the Items tab.
	local itemsTab = build.itemsTab
	itemsTab.displayItem = nil
	itemsTab:CreateDisplayItemFromRaw(req.itemText:gsub("\r\n", "\n"), true)
	local item = itemsTab.displayItem
	if not item or not item.base then error("PoB could not parse this item") end

	local skillIdx = req.skills
	if type(skillIdx) ~= "table" or #skillIdx == 0 then skillIdx = { build.mainSocketGroup } end

	itemsTab:UpdateSockets()
	local weaponSet = build.calcsTab.mainEnv and build.calcsTab.mainEnv.weaponSet or itemsTab.activeItemSet.weaponSet
	local slots = {}
	for slotName, slot in pairs(itemsTab.slots) do
		if itemsTab:IsItemValidForSlot(item, slotName) and not slot.inactive
			and (not slot.weaponSet or slot.weaponSet == weaponSet)
			and (slot.weaponSet or slot.shown()) then
			local selItem = itemsTab.items[slot.selItemId]
			local savedMain = build.mainSocketGroup

			local mainOut = calcFunc({ repSlotName = slotName, repItem = item })
			local core = {}
			for _, s in ipairs(CORE_STATS) do
				local before, after = calcBase[s.key] or 0, mainOut[s.key] or 0
				core[#core + 1] = { key = s.key, label = s.label, before = before, after = after }
			end

			local skills = {}
			for _, idx in ipairs(skillIdx) do
				local group = socketGroups()[idx]
				if group and hasActiveSkill(group) then
					local out = calcFunc({ repSlotName = slotName, repItem = item, mainSocketGroup = idx })
					skills[#skills + 1] = {
						index = idx,
						label = groupLabel(group, idx),
						before = skillDPS(baseForSkill(idx)),
						after = skillDPS(out),
					}
				end
			end
			build.mainSocketGroup = savedMain

			slots[#slots + 1] = {
				slot = slotName,
				label = slot.label or slotName,
				replacing = selItem and { name = selItem.name, rarity = selItem.rarity } or nil,
				core = core,
				skills = skills,
				pobLines = compareLines(mainOut),
			}
		end
	end
	table.sort(slots, function(a, b) return a.slot < b.slot end)

	return {
		item = { name = item.name, base = item.baseName, rarity = item.rarity, type = item.type },
		slots = slots,
	}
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
