-- Upgrade finder: works out which affixes and combinations of affixes help the character most in
-- one slot, and rates real trade listings. No network access: the app does the searching.
--
--   {"cmd":"upgradeSlots"}
--   {"cmd":"upgradePlan","slot":"Weapon 2","weaponSet":1,"skills":["7:1:1"],"mustHave":[{"id":"explicit.stat_123","min":3}]}
--        "goal":"damage" | "defence" | "both", "resists":"keep" | "total" | "ignore",
--        "attributes":"need" | "keep" | "ignore"  (default: damage, ignore, need)
--        "itemType":"Sceptre", "base":"Rattling Sceptre", "grants":"Skeletal Warrior Minion"  (optional:
--        another type for a weapon slot, one base, only items that grant this skill)
--        "defences":"Armour/Evasion"  (optional: only armour with exactly these)
--       then {"cmd":"upgradeStep"} until "done": the work is split up so comparisons still get
--       answered in between. The last step returns "sets" (affix combinations worth searching for).
--   {"cmd":"upgradeRefine","set":2,"off":[1]}  then upgradeStep again: what to search for with another of
--       the sets, without some of its affixes (both count from 1). For the last finished plan.
--   {"cmd":"rateListings","slot":"Weapon 2","weaponSet":1,"skills":["7:1:1"],"goal":..,"resists":..,"attributes":..,"listings":[<trade API entries>]}
return function(commands, ctx)
	local tradeHelpers = LoadModule("Classes/TradeHelpers")
	local queryMods = LoadModule("Data/QueryMods.lua")

	local STEP_MS = 250
	local CANDIDATES = { Prefix = 8, Suffix = 7 } -- affixes that take part in combinations
	local MAX_SIDE = 3                            -- prefixes / suffixes on a rare item
	local BEAM = 10                               -- partial combinations kept at each size
	local EXTRA = 3                               -- affixes added on top of the must-haves
	local ELEMENTS = { "Fire", "Cold", "Lightning" }
	local ATTRIBUTES = { "Str", "Dex", "Int" }
	local ATTRIBUTE_NAMES = { Str = "Strength", Dex = "Dexterity", Int = "Intelligence" }
	local PSEUDO = "pseudo.pseudo_total_"         -- the trade site's totals over all affixes of an item
	local SETS = 3                                -- combinations returned
	local ROLLS = { 0.6, 0.7, 0.8, 0.9, 1 }       -- how good affixes have to be, relative to the pool's
	local BETTER = 1.02                           -- what a listing with just the asked affixes should reach
	local ALTERNATIVES = 8                        -- interchangeable affixes in a search
	local WEIGHTS = 12                            -- single affix scores returned, to show

	local job -- plan in progress; dropped when the character changes
	local refine -- works out the search for a choice of affixes from the last finished plan

	-- The site has one category for every shield. PoB sends targes to the focuses, and tower and crest
	-- shields to categories of their own, where nothing is ever found.
	local SHIELDS = { Targe = true, ["Tower Shield"] = true, ["Crest Shield"] = true }
	local function tradeCategory(slotName, item)
		local query, category = tradeHelpers.getTradeCategory(slotName, item)
		if query and item and SHIELDS[item.type] then query = "armour.shield" end
		return query, category
	end
	ctx.tradeCategory = tradeCategory

	local function isWeaponSlot(slot)
		return slot.weaponSet and slot.slotName:match("^Weapon %d") and not slot.slotName:match("Socket")
	end

	-- Slots that can be searched. Jewels, flasks and charms have too few affixes to be worth it yet.
	local function searchableSlots()
		local itemsTab = build.itemsTab
		local list = {}
		for name, slot in pairs(itemsTab.slots) do
			local item = itemsTab.items[slot.selItemId]
			if item and item.base and not slot.nodeId and not slot.inactive and not name:match("Flask")
				and not name:match("Charm") and not name:match("Jewel") and not name:match("Socket") then
				-- PoB names the third set's slots "Weapon 1 Set 3"; its categories only need "Weapon 1".
				local base = ctx.baseWeaponSlotName(name)
				local query, category = tradeCategory(base, item)
				if category then
					list[#list + 1] = { slotName = name, base = base, weaponSet = isWeaponSlot(slot) and slot.weaponSet or nil,
						item = item, query = query, category = category }
				end
			end
		end
		table.sort(list, function(a, b)
			if (a.weaponSet or 9) ~= (b.weaponSet or 9) then return (a.weaponSet or 9) < (b.weaponSet or 9) end
			return a.slotName < b.slotName
		end)
		return list
	end

	local function findSlot(name)
		for _, s in ipairs(searchableSlots()) do
			if s.slotName == name then return s end
		end
		error("nothing is equipped in " .. tostring(name), 0)
	end

	-- -----------------------------------------------------------------------
	-- Item types and bases to choose from
	-- -----------------------------------------------------------------------
	-- PoB's affix data has hardly anything under "Quarterstaff".
	local function affixRange(entry, category)
		return entry[category] or (category == "Quarterstaff" and entry["2HWeapon"]) or nil
	end

	-- What a piece of armour defends with, by the attributes it needs: that's also how the trade site can
	-- tell them apart. The lowest bases need none.
	local DEFENCES = { { "str", "Armour" }, { "dex", "Evasion" }, { "int", "Energy Shield" } }
	local function defencesOf(base)
		if not base.armour then return end
		local names = {}
		for _, d in ipairs(DEFENCES) do
			if base.req and (base.req[d[1]] or 0) > 0 then names[#names + 1] = d[2] end
		end
		return names[1] and table.concat(names, "/") or base.subType
	end

	-- The levelled skill a base always grants. Spears, shields etc. grant theirs on every base.
	local function baseGrants(base)
		for line in (base.implicit or ""):gmatch("[^\n]+") do
			local name = line:match("^Grants Skill: Level %(%d+%-%d+%) (.+)$")
			if name then return name end
		end
	end

	-- Trade site ids of granted skills, by name.
	local skillIds
	local function grantId(name)
		if not skillIds then
			skillIds = {}
			for _, group in ipairs(LoadModule("Data/TradeSiteStats.lua")) do
				if group.id == "skill" then
					for _, entry in ipairs(group.entries) do
						local skill = entry.text:match("^Grants Skill: Level # (.+)$")
						if skill and not skillIds[skill] then skillIds[skill] = entry.id end
					end
				end
			end
		end
		return skillIds[name]
	end

	local function hasAffixes(category)
		for _, entry in pairs(queryMods.Explicit) do
			if affixRange(entry, category) then return true end
		end
		return false
	end

	local allTypes
	-- type -> its category and bases. Bases of one name can differ in the skill they grant.
	local function itemTypes()
		if allTypes then return allTypes end
		allTypes = {}
		for _, base in pairs(data.itemBases) do
			if not base.hidden and base.name and base.tags then
				local info = allTypes[base.type]
				if not info then
					info = { bases = {}, seen = {}, sample = base }
					allTypes[base.type] = info
				end
				local grants = baseGrants(base)
				local id = base.name .. "|" .. (grants or "")
				if not info.seen[id] then
					info.seen[id] = true
					info.bases[#info.bases + 1] = { name = base.name, grants = grants, group = base.subType, level = base.req and base.req.level or 1, base = base }
				end
			end
		end
		for _, info in pairs(allTypes) do
			table.sort(info.bases, function(a, b)
				if a.name ~= b.name then return a.name < b.name end
				return (a.grants or "") < (b.grants or "")
			end)
			for i, entry in ipairs(info.bases) do
				local before, after = info.bases[i - 1], info.bases[i + 1]
				entry.ambiguous = before and before.name == entry.name or after and after.name == entry.name or nil
			end
		end
		return allTypes
	end

	local allUniques
	-- type -> its uniques, from PoB's own list: name, then a line per base it has had, newest last.
	local function uniquesOf(kind)
		if not allUniques then
			allUniques = {}
			local typeOf = {}
			for name, info in pairs(itemTypes()) do
				for _, entry in ipairs(info.bases) do typeOf[entry.name] = name end
			end
			for source, list in pairs(data.uniques) do
				for _, raw in ipairs(source ~= "race" and type(list) == "table" and list or {}) do
					local name, base
					for line in raw:gmatch("[^\r\n]+") do
						line = line:gsub("{.-}", ""):match("^%s*(.-)%s*$")
						if not name then name = line
						elseif typeOf[line] then base = line end
					end
					if base then
						local ofType = allUniques[typeOf[base]] or { seen = {} }
						allUniques[typeOf[base]] = ofType
						if not ofType.seen[name .. "|" .. base] then
							ofType.seen[name .. "|" .. base] = true
							ofType[#ofType + 1] = { name = name, base = base }
						end
					end
				end
			end
			for _, list in pairs(allUniques) do
				list.seen = nil
				table.sort(list, function(a, b)
					if a.name ~= b.name then return a.name < b.name end
					return a.base < b.base
				end)
			end
		end
		return allUniques[kind] or {}
	end

	-- Types that can go in the slot: just the current one, except for weapons.
	local function typesFor(slot)
		if not slot.weaponSet then return { slot.item.type } end
		local itemsTab = build.itemsTab
		local offName = slot.base == "Weapon 1" and weaponSetSlotName("Weapon 2", slot.weaponSet)
		local offSlot = offName and itemsTab.slots[offName]
		local off = offSlot and itemsTab.items[offSlot.selItemId]
		local list = {}
		for name, info in pairs(itemTypes()) do
			local item = { type = name, base = info.sample, rarity = "RARE" }
			local _, category = tradeCategory(slot.base, item)
			local fits = category and itemsTab:IsItemValidForSlot(item, slot.slotName) and (name == "Bow" or not (off and off.type == "Quiver"))
			if name == slot.item.type or fits and hasAffixes(category) then list[#list + 1] = name end
		end
		table.sort(list)
		return list
	end

	-- Points the target at what to search for: baseName and base are what test items are made of.
	local function choose(target, req, limits)
		local kind = req.itemType or target.item.type
		local info = itemTypes()[kind]
		local allowed = false
		for _, name in ipairs(typesFor(target)) do if name == kind then allowed = true end end
		if not allowed then error("that item type can't go in this slot", 0) end
		target.base, target.baseName = target.item.base, target.item.baseName
		target.sameType = kind == target.item.type
		if not target.sameType then
			target.query, target.category = tradeCategory(ctx.baseWeaponSlotName(target.slotName), { type = kind, base = info.sample })
		end
		for _, line in ipairs(target.item.implicitModLines) do
			target.grantLine = target.grantLine or line.line:match("^Grants Skill: Level %d+ .+$")
		end
		if target.sameType and not req.base and not req.grants and not req.defences then return end

		-- The best base the character has the level for, out of those asked for.
		local best, heavy
		for _, entry in ipairs(info and info.bases or {}) do
			if (not req.base or entry.name == req.base) and (not req.grants or entry.grants == req.grants)
				and (not req.defences or defencesOf(entry.base) == req.defences) and entry.level <= (build.characterLevel or 100) then
				-- Of a kind of armour, the best one the character can also wear.
				local fits = true
				for _, attr in ipairs(ATTRIBUTES) do
					local asks = entry.base.req and entry.base.req[attr:lower()] or 0
					if limits and not req.base and asks > limits[attr:lower()] then fits = false end
				end
				if not fits then heavy = true
				elseif not best or entry.level > best.level then best = entry end
			end
		end
		if not best and heavy then error(("you don't have the attributes for %s %s. Pick another armour type, or set Attributes to ignore"):format(req.defences, kind), 0) end
		if not best then error("no " .. kind .. " you have the level for is like that", 0) end
		target.chosen = (req.base or (req.defences and req.defences .. " " or "") .. kind) .. (req.grants and " with " .. req.grants or "")
		target.base, target.baseName = best.base, best.name
		local level = target.grantLine and best.grants and target.grantLine:match("^Grants Skill: Level (%d+) (.+)$")
		if not level or not target.grantLine:find(best.grants, 1, true) then level = 20 end
		target.grantLine = best.grants and ("Grants Skill: Level %s %s"):format(level, best.grants) or nil
		-- Names shared by several bases are told apart by the skill alone.
		if req.base and not (best.ambiguous and best.grants) then target.wantBase = req.base end
		local skill = req.grants or best.ambiguous and req.base and best.grants
		if skill then
			local id = grantId(skill)
			if not id then error("the trade site can't search for " .. skill, 0) end
			target.wantGrants = { id = id, text = skill }
		end
	end

	local function affixText(entry)
		return (entry.tradeMod.text:gsub("%s*%(Local%)", ""))
	end

	-- The site's pseudo totals that can be a must-have: cold resistance from a cold and from a fire and cold
	-- affix together. line: how to give a test item that much; share: of the total, in each of its parts.
	local TOTALS = {
		total_life = { side = "Prefix", line = "+%d to maximum Life" },
		total_mana = { side = "Prefix", line = "+%d to maximum Mana" },
		total_energy_shield = { side = "Prefix", line = "+%d to maximum Energy Shield" },
		total_strength = { side = "Suffix", line = "+%d to Strength" },
		total_dexterity = { side = "Suffix", line = "+%d to Dexterity" },
		total_intelligence = { side = "Suffix", line = "+%d to Intelligence" },
		total_attributes = { side = "Suffix", line = "+%d to all Attributes", share = 3 },
		total_fire_resistance = { side = "Suffix", line = "+%d%% to Fire Resistance" },
		total_cold_resistance = { side = "Suffix", line = "+%d%% to Cold Resistance" },
		total_lightning_resistance = { side = "Suffix", line = "+%d%% to Lightning Resistance" },
		total_chaos_resistance = { side = "Suffix", line = "+%d%% to Chaos Resistance" },
		total_elemental_resistance = { side = "Suffix", line = "+%d%% to all Elemental Resistances", share = 3 },
		total_resistance = { side = "Suffix", line = "+%d%% to all Elemental Resistances", share = 3 },
	}
	-- What each total can get from the affixes of an item type.
	--   min, max: of the smallest affix, and of all of them together; best: the most one affix gives
	--   only: the affix that gives nothing else, by stat id
	local totalsByCategory = {}
	local function totalsOf(category)
		if totalsByCategory[category] then return totalsByCategory[category] end
		local totals = {}
		totalsByCategory[category] = totals
		for _, entry in pairs(queryMods.Explicit) do
			local range = affixRange(entry, category)
			if range and range.max > 0 then
				local gives, whole = {}, {}
				ctx.addTotals((affixText(entry):gsub("#", "1")), function(name, amount, all)
					gives[name] = (gives[name] or 0) + amount
					whole[name] = all
					if name:find("^total_%a+_resistance$") and name ~= "total_chaos_resistance" then
						gives.total_elemental_resistance = (gives.total_elemental_resistance or 0) + amount
					end
				end)
				for name, each in pairs(gives) do
					if TOTALS[name] then
						local t = totals[name] or { min = math.huge, max = 0, best = 0, only = {} }
						totals[name] = t
						t.min, t.max, t.best = math.min(t.min, range.min * each), t.max + range.max * each, math.max(t.best, range.max * each)
						if whole[name] and name ~= "total_attributes" or gives.total_resistance == 1 and name:find("^total_%a+_resistance$") then t.only[entry.tradeMod.id] = true end
					end
				end
			end
		end
		return totals
	end
	local totalTexts
	local function totalText(name)
		if not totalTexts then
			totalTexts = {}
			for _, group in ipairs(LoadModule("Data/TradeSiteStats.lua")) do
				for _, entry in ipairs(group.entries) do totalTexts[entry.id] = (entry.text:gsub("^%+", "")) end
			end
		end
		return totalTexts[PSEUDO .. name:gsub("^total_", "")]
	end

	function commands.upgradeSlots()
		ctx.requireLoaded()
		local slots, affixes, types = {}, {}, {}
		local sets = {}
		for _, s in ipairs(searchableSlots()) do if s.weaponSet then sets[s.weaponSet] = true end end
		local several = next(sets, next(sets)) ~= nil
		for _, s in ipairs(searchableSlots()) do
			local offered = typesFor(s)
			slots[#slots + 1] = {
				slot = s.slotName,
				label = s.weaponSet and several and ("%s (Set %d)"):format(s.base, s.weaponSet) or s.base,
				weaponSet = s.weaponSet,
				item = s.item.name,
				type = s.item.type,
				types = offered,
				grants = baseGrants(s.item.base),
			}
			for _, name in ipairs(offered) do
				if not types[name] then
					local info = itemTypes()[name] or { bases = {} }
					local _, category = tradeCategory(s.base, { type = name, base = info.sample })
					local bases, grants, seen, defences = {}, {}, {}, {}
					for _, entry in ipairs(info.bases) do
						if entry.level <= (build.characterLevel or 100) then
							bases[#bases + 1] = { name = entry.name, grants = entry.grants, group = entry.group, ambiguous = entry.ambiguous, defences = defencesOf(entry.base) }
							local kinds = defencesOf(entry.base)
							if kinds and not seen["defences " .. kinds] then
								seen["defences " .. kinds] = true
								defences[#defences + 1] = kinds
							end
							if entry.grants and not seen[entry.grants] and grantId(entry.grants) then
								seen[entry.grants] = true
								grants[#grants + 1] = entry.grants
							end
						end
					end
					table.sort(grants)
					-- Single ones first, then the mixed ones.
					table.sort(defences, function(a, b)
						local _, x = a:gsub("/", "")
						local _, y = b:gsub("/", "")
						if x ~= y then return x < y end
						return a < b
					end)
					types[name] = { category = category, bases = bases, grants = grants, defences = defences, uniques = uniquesOf(name) }
					if not affixes[category] then
						local list = {}
						for _, entry in pairs(queryMods.Explicit) do
							local range = affixRange(entry, category)
							if range then
								list[#list + 1] = { id = entry.tradeMod.id, text = affixText(entry), min = range.min, max = range.max }
							end
						end
						for name, t in pairs(totalsOf(category)) do
							if totalText(name) then
								list[#list + 1] = { id = PSEUDO .. name:gsub("^total_", ""), text = totalText(name), min = t.min, max = t.max, total = true }
							end
						end
						table.sort(list, function(x, y)
							if x.total ~= y.total then return x.total or false end
							return x.text < y.text
						end)
						affixes[category] = list
					end
				end
			end
		end
		return { slots = slots, affixes = affixes, types = types }
	end

	-- -----------------------------------------------------------------------
	-- Scoring
	-- -----------------------------------------------------------------------
	-- The skills to judge by: the user's, or the weapon set's own best if none of those works there.
	local function skillsFor(target, wanted, goal)
		local set = target.weaponSet
		local keys = {}
		for _, key in ipairs(wanted or {}) do
			local i = ctx.parseKey(key)
			local group = i and ctx.socketGroups()[i]
			if group and ctx.hasActiveSkill(group) and ctx.skillDPS(ctx.baseForEntry(key, set)) > 0 then keys[#keys + 1] = key end
		end
		if #keys == 0 then
			keys = ctx.topSkills(ctx.listEntries(), set, function()
				return { repSlotName = target.slotName, repItem = target.item, weaponSet = set }
			end)
			keys = { keys[1] }
		end
		-- A purely defensive search works without any.
		if #keys == 0 and goal ~= "defence" then error("none of your skills does damage with this weapon set", 0) end
		return keys
	end

	local function labelsOf(keys)
		local labels, list = {}, {}
		for _, e in ipairs(ctx.listEntries()) do labels[e.key] = e.label end
		for i, key in ipairs(keys) do list[i] = labels[key] or key end
		return list
	end

	-- Runs a calculation with the item in the target slot. PoB's preview needs help with two things:
	--  - It keeps the skill the old item granted. Here it goes, unless the new one has it too, at
	--    that one's level (PoB still lowers it to what the attributes allow).
	--  - It takes a sceptre in the main hand for a two-hander and drops the off-hand
	--    (PathOfBuilding-PoE2 issue 3101).
	-- fn gets the socket groups that are gone.
	local function swapped(target, item, fn)
		local undo, lost = {}, {}
		if item.base.type == "Sceptre" and not data.weaponTypeInfo.Sceptre then
			data.weaponTypeInfo.Sceptre = { oneHand = true, melee = false, flag = "Sceptre" }
			undo[#undo + 1] = function() data.weaponTypeInfo.Sceptre = nil end
		end
		for i, group in ipairs(ctx.socketGroups()) do
			local gem = group.gemList[1]
			if gem and group.slot == target.slotName and group.sourceItem and group.source == target.item.modSource then
				local level
				for _, grant in ipairs(item.grantedSkills or {}) do
					if grant.skillId == gem.skillId then level = grant.level end
				end
				local enabled, before = group.enabled, gem.sourceLevel
				undo[#undo + 1] = function() group.enabled, gem.sourceLevel = enabled, before end
				if level then gem.sourceLevel = level else group.enabled, lost[i] = false, gem.nameSpec or "a skill" end
			end
		end
		local ok, result = pcall(fn, lost)
		for _, f in ipairs(undo) do f() end
		if not ok then error(result, 0) end
		return result
	end

	local function skillWith(target, item, key)
		return swapped(target, item, function(lost)
			if lost[ctx.parseKey(key)] then return 0 end
			return ctx.skillDPS(ctx.calcEntry(key, { repSlotName = target.slotName, repItem = item, weaponSet = target.weaponSet }))
		end)
	end

	-- Average DPS change over the skills, as a ratio: 1 = same as now.
	local function damageScorer(target, keys)
		return function(item)
			local sum, n = 0, 0
			for _, key in ipairs(keys) do
				local before = ctx.skillDPS(ctx.baseForEntry(key, target.weaponSet))
				if before > 0 then
					local after = skillWith(target, item, key)
					sum, n = sum + after / before, n + 1
				end
			end
			return n > 0 and sum / n or 0
		end
	end

	local function calcWith(target, item)
		return swapped(target, item, function()
			return ctx.calc({ repSlotName = target.slotName, repItem = item, weaponSet = target.weaponSet })
		end)
	end

	-- Weapon sets an item in this slot counts for: armour and jewellery are worn with all of them, and
	-- each has its own weapons, gems and passives. false = the active one.
	local function setsWith(target)
		if target.weaponSet then return { target.weaponSet } end
		local sets, seen = {}, {}
		for _, s in ipairs(searchableSlots()) do
			if s.weaponSet and not seen[s.weaponSet] then
				seen[s.weaponSet] = true
				sets[#sets + 1] = s.weaponSet
			end
		end
		return #sets > 0 and sets or { false }
	end

	local function calcSet(target, set, item)
		if not item then return ctx.calc({ weaponSet = set or nil }) end
		return swapped(target, item, function()
			return ctx.calc({ repSlotName = target.slotName, repItem = item, weaponSet = set or nil })
		end)
	end

	-- How much of an attribute is missing for the gear and gems, 0 if none. Already short of it
	-- before (PoB missing something): not this item's fault.
	local function shortOf(attr, out, base)
		if (base["Req" .. attr] or 0) > (base[attr] or 0) then return 0 end
		return math.max(0, (out["Req" .. attr] or 0) - (out[attr] or 0))
	end

	local function resistTotal(out, element)
		return out[element .. "ResistTotal"] or out[element .. "Resist"] or 0
	end

	local function goalScore(goal, damage, defence)
		if goal == "defence" then return defence end
		if goal == "both" then return (damage + defence) / 2 end
		return damage
	end

	local function resistLine(element, amount)
		return ("%s%d%% to %s Resistance"):format(amount < 0 and "-" or "+", math.abs(amount), element)
	end

	local function addLine(item, line)
		local list, extra = modLib.parseMod(line)
		if not list or extra then error("PoB can't read: " .. line, 0) end
		table.insert(item.explicitModLines, { line = line, modList = list, extra = extra, modTags = {} })
	end

	-- Effective HP as if the elemental resistances were moved around on the other gear: each as it
	-- is now, and what the item adds in total shared between them. Changes the item: use it last.
	local function evenedOut(target, item, base, out)
		local add, net, change = {}, 0, false
		for _, element in ipairs(ELEMENTS) do
			add[element] = resistTotal(base, element) - resistTotal(out, element)
			net = net - add[element]
		end
		for _, element in ipairs(ELEMENTS) do
			local amount = math.floor(add[element] + math.max(0, net) / 3 + 0.5)
			if amount ~= 0 then
				addLine(item, resistLine(element, amount))
				change = true
			end
		end
		if not change then return out.TotalEHP or 0 end
		item:BuildModList()
		return calcWith(target, item).TotalEHP or 0
	end

	local function testItem(target, lines)
		return new("Item"):Item("Rarity: RARE\nUpgrade Test\n" .. target.baseName .. "\nQuality: 20\n"
			.. (target.grantLine and "Implicits: 1\n" .. target.grantLine or "Implicits: 0") .. "\n" .. table.concat(lines, "\n"))
	end

	local function average(line)
		return (line:gsub("%((%-?[%d%.]+)%-(%-?[%d%.]+)%)", function(a, b)
			local mid = (tonumber(a) + tonumber(b)) / 2
			return a:find("%.") and ("%.2f"):format(mid) or tostring(math.floor(mid + 0.5))
		end))
	end

	-- What the trade site compares with: one number, or the middle of "Adds 10 to 20".
	local function tradeValue(line)
		local sum, n = 0, 0
		for num in line:gmatch("%d+%.?%d*") do sum, n = sum + tonumber(num), n + 1 end
		return n > 0 and sum / n or 1
	end

	-- The line with its numbers at a share of their value.
	local function scaled(line, roll)
		return (line:gsub("%d+%.?%d*", function(num)
			local value = tonumber(num) * roll
			return num:find("%.") and ("%.2f"):format(value) or tostring(math.max(1, math.floor(value + 0.5)))
		end))
	end

	local function entryFor(hash)
		return queryMods.Explicit[tostring(hash)] or queryMods.Explicit[hash]
	end

	-- One candidate per affix group, at a good but findable tier: the second best at this level.
	local function affixPool(target, level)
		local tags = target.base.tags
		local groups = {}
		-- PoB tags every belt as one from the Genesis Tree (Breach). Affixes that need that are rarely for sale.
		local special = {}
		for _, mod in pairs(data.itemMods.Item) do
			if CANDIDATES[mod.type] and (mod.level or 0) <= level and mod.weightKey and mod.tradeHashes then
				for i, key in ipairs(mod.weightKey) do
					if tags[key] then
						if mod.weightVal[i] > 0 then
							groups[mod.group] = groups[mod.group] or {}
							table.insert(groups[mod.group], mod)
							if key:match("^genesis_tree") then special[mod.group] = true end
						end
						break
					end
				end
			end
		end
		local pool = {}
		for group, mods in pairs(groups) do
			table.sort(mods, function(a, b)
				if a.level ~= b.level then return a.level > b.level end
				return tostring(a[1]) > tostring(b[1])
			end)
			local mod = mods[2] or mods[1]
			local affix = { type = mod.type, group = group, special = special[group], lines = {}, stats = {} }
			for hash, lines in pairs(mod.tradeHashes) do
				local entry = entryFor(hash)
				for _, line in ipairs(lines) do
					local text = average(line)
					affix.lines[#affix.lines + 1] = text
					if entry and affixRange(entry, target.category) then
						affix.stats[#affix.stats + 1] = { id = entry.tradeMod.id, text = affixText(entry), value = tradeValue(text), line = text }
					end
				end
			end
			table.sort(affix.lines)
			affix.name = table.concat(affix.lines, " / ")
			if #affix.stats > 0 then pool[#pool + 1] = affix end
		end
		table.sort(pool, function(a, b) return a.name < b.name end)
		return pool
	end

	-- Affixes that don't roll normally: desecrated ones and corruptions. The site has an id per source.
	local siteTexts
	local function rarePool(target, level)
		if not siteTexts then
			siteTexts = {}
			for _, group in ipairs(LoadModule("Data/TradeSiteStats.lua")) do
				for _, entry in ipairs(group.entries) do siteTexts[entry.id] = entry.text end
			end
		end
		local best = {}
		for _, source in ipairs({ "Desecrated", "Corruption" }) do
			for _, mod in pairs(data.itemMods[source] or {}) do
				if (mod.level or 0) <= level and mod.weightKey and mod.tradeHashes and mod[1] and not mod[2] then
					for i, key in ipairs(mod.weightKey) do
						if target.base.tags[key] then
							if mod.weightVal[i] > 0 then
								local hash, lines = next(mod.tradeHashes)
								local text = lines and lines[1] and average(lines[1])
								if text and not next(mod.tradeHashes, hash) and (not best[hash] or tradeValue(text) > best[hash].value) then
									local ids = {}
									for _, kind in ipairs({ "explicit", "desecrated", "enchant" }) do
										local id = kind .. ".stat_" .. tostring(hash)
										if siteTexts[id] then ids[#ids + 1] = id end
									end
									if #ids > 0 then best[hash] = { name = text, lines = { text }, ids = ids, text = siteTexts[ids[1]], value = tradeValue(text) } end
								end
							end
							break
						end
					end
				end
			end
		end
		local pool = {}
		for _, affix in pairs(best) do pool[#pool + 1] = affix end
		table.sort(pool, function(a, b) return a.name < b.name end)
		return pool
	end

	-- A must-have affix as an item line, and whether it uses up a prefix or a suffix.
	local function lockedAffix(target, want, pool)
		for _, affix in ipairs(pool) do
			for _, stat in ipairs(affix.stats) do
				if stat.id == want.id then
					return { type = affix.type, group = affix.group, name = affix.name, lines = affix.lines,
						stats = affix.stats, id = want.id, min = want.min }
				end
			end
		end
		for _, entry in pairs(queryMods.Explicit) do
			local range = affixRange(entry, target.category)
			if entry.tradeMod.id == want.id and range then
				local value = math.max(want.min or 0, math.ceil((range.min + range.max) / 2))
				local text = affixText(entry)
				local line = text:gsub("%+?#", (text:find("+#", 1, true) or entry.usePositiveSign) and "+" .. value or tostring(value))
				return { name = line, lines = { line }, stats = { { id = want.id, text = text, value = value } }, id = want.id, min = want.min }
			end
		end
		error("that affix can't appear on this item type", 0)
	end

	-- A total as a must-have: the line that gives it, and how many affixes it takes up.
	local function lockedTotal(target, want, pool)
		local name = "total_" .. want.id:sub(#PSEUDO + 1)
		local t, kind = totalsOf(target.category)[name], TOTALS[name]
		if not t then error("that total can't appear on this item type", 0) end
		local min = math.max(want.min or 0, 1)
		local groups = {}
		for _, affix in ipairs(pool) do
			if #affix.stats == 1 and t.only[affix.stats[1].id] then groups[#groups + 1] = affix.group end
		end
		return { name = (totalText(name):gsub("#", tostring(min))), lines = { kind.line:format(math.ceil(min / (kind.share or 1))) }, groups = groups,
			side = kind.side, takes = math.ceil(min / t.best), stats = { { id = want.id, text = totalText(name), value = min } }, id = want.id, min = want.min }
	end

	-- What the new item has to bring so that nothing is lost: resistances (depending on what the
	-- user wants) and attributes that the other gear and gems need. As trade site totals.
	local function itemNeeds(target, resists, attributes)
		local base = ctx.calc({ weaponSet = target.weaponSet })
		-- The runes in the current item are copied to a new one of the same type.
		local runeLines = target.sameType and target.item.runeModLines or {}
		-- Its own requirements don't count: those are limited separately.
		local without = calcWith(target, testItem(target, { "100% reduced Attribute Requirements" }))
		local runes = { Fire = 0, Cold = 0, Lightning = 0, Chaos = 0 }
		for _, mod in ipairs(runeLines) do
			local amount, kind = mod.line:match("([%d%.]+)%% to (.-) Resistance")
			if amount then
				for element in pairs(runes) do
					if kind:find(element) or (kind:lower() == "all elemental" and element ~= "Chaos") then runes[element] = runes[element] + tonumber(amount) end
				end
			end
		end
		local needs, suffixes = {}, 0
		local function need(stat, text, min, perAffix)
			if min >= 1 then
				needs[#needs + 1] = { id = PSEUDO .. stat, text = text, min = math.ceil(min) }
				suffixes = suffixes + math.ceil(min / perAffix)
			end
		end
		if resists == "keep" then
			for _, element in ipairs({ "Fire", "Cold", "Lightning", "Chaos" }) do
				local key = element .. "Resist"
				-- Only up to the cap: anything above it can go.
				if (without[key] or 0) < (base[key] or 0) then
					need(element:lower() .. "_resistance", element .. " Resistance", base[key] - resistTotal(without, element) - runes[element], 40)
				end
			end
		elseif resists == "total" then
			local sum = 0
			for _, element in ipairs(ELEMENTS) do
				sum = sum + resistTotal(base, element) - resistTotal(without, element) - runes[element]
			end
			need("elemental_resistance", "Elemental Resistance in total", sum, 40)
		end
		if attributes ~= "ignore" then
			local blank = testItem(target, { "100% reduced Attribute Requirements" })
			local probe = testItem(target, { "100% reduced Attribute Requirements", "+100 to all Attributes" })
			local most = {}
			for _, set in ipairs(setsWith(target)) do
				local before, after, more = calcSet(target, set), calcSet(target, set, blank), calcSet(target, set, probe)
				for _, attr in ipairs(ATTRIBUTES) do
					local short = shortOf(attr, after, before)
					if attributes == "keep" then short = math.max(short, (before[attr] or 0) - (after[attr] or 0)) end
					-- "Increased Strength" passives make each point on the item worth more.
					local worth = ((more[attr] or 0) - (after[attr] or 0)) / 100
					if short > 0 and worth > 0 then most[attr] = math.max(most[attr] or 0, short / worth) end
				end
			end
			for _, attr in ipairs(ATTRIBUTES) do
				local name = ATTRIBUTE_NAMES[attr]
				local runeAmount = 0
				for _, mod in ipairs(runeLines) do
					local amount, kind = mod.line:match("^%+(%d+) to (.+)$")
					if amount and (kind:find(name) or kind == "all Attributes") then runeAmount = runeAmount + tonumber(amount) end
				end
				need(name:lower(), name, (most[attr] or 0) - runeAmount, 30)
			end
		end
		return needs, suffixes
	end

	local function planWork(target, keys, mustHave, level, goal, reserved, resists, rarity)
		-- Magic items have one of each.
		local maxSide = rarity == "magic" and 1 or MAX_SIDE
		local damage = damageScorer(target, keys)
		local evaluations = 0
		local base = ctx.calc({ weaponSet = target.weaponSet })
		-- Other gear or the needs above take care of the resistances the current item has, so
		-- affixes are judged with those in place. Chaos only when it's kept: ratings count its loss.
		local resistLines = {}
		if goal ~= "damage" then
			local without = calcWith(target, testItem(target, {}))
			for _, element in ipairs(resists == "keep" and { "Fire", "Cold", "Lightning", "Chaos" } or ELEMENTS) do
				local amount = math.floor(resistTotal(base, element) - resistTotal(without, element) + 0.5)
				if amount ~= 0 then resistLines[#resistLines + 1] = resistLine(element, amount) end
			end
		end
		local function score(item)
			local dps = goal ~= "defence" and damage(item) or 0
			local ehp = goal ~= "damage" and (calcWith(target, item).TotalEHP or 0) / math.max(1, base.TotalEHP or 0) or 0
			return goalScore(goal, dps, ehp)
		end
		local function rate(affixes)
			local lines = { unpack(resistLines) }
			for _, affix in ipairs(affixes) do
				for _, line in ipairs(affix.lines) do lines[#lines + 1] = line end
			end
			evaluations = evaluations + 1
			job.evaluations = evaluations
			local value = score(testItem(target, lines))
			coroutine.yield()
			return value
		end

		job.phase = "affixes"
		local pool = affixPool(target, level)
		local locked, lockedGroups, side = {}, {}, { Prefix = 0, Suffix = 0 }
		local sums = {}
		for _, want in ipairs(mustHave) do
			local sum = want.id:sub(1, #PSEUDO) == PSEUDO
			if sum then sums[#sums + 1] = lockedTotal(target, want, pool) end
			local affix = not sum and lockedAffix(target, want, pool)
			if affix and not (affix.group and lockedGroups[affix.group]) then
				locked[#locked + 1] = affix
				if affix.group then lockedGroups[affix.group] = true end
				if affix.type then side[affix.type] = side[affix.type] + 1 end
			end
		end
		if side.Prefix > maxSide or side.Suffix > maxSide then
			error(maxSide == 1 and "no magic item can have all of those affixes: at most one prefix and one suffix"
				or "no item can have all of those affixes: at most 3 prefixes and 3 suffixes", 0)
		end

		-- Totals come last: another must-have can be part of one. Then that one is on the test item already.
		for _, sum in ipairs(sums) do
			local has = false
			for _, group in ipairs(sum.groups) do has = has or lockedGroups[group] end
			if has then
				sum.lines = {}
			else
				side[sum.side] = math.min(maxSide, side[sum.side] + sum.takes)
				for _, group in ipairs(sum.groups) do lockedGroups[group] = true end
			end
			locked[#locked + 1] = sum
		end

		-- Leave room for the resistances and attributes the item has to have.
		local extra = math.max(1, math.min(EXTRA, 4 - reserved))
		side.Suffix = math.max(side.Suffix, math.min(maxSide, side.Suffix + reserved))

		-- Score single affixes on a blank item: that ranks listings better than on the current one.
		local blank = rate({})
		if target.chosen and goal ~= "defence" and damage(testItem(target, {})) == 0 then
			error(("your skills (%s) do no damage with %s: pick others in Settings, or improve effective HP"):format(table.concat(labelsOf(keys), ", "), target.chosen), 0)
		end
		job.total = #pool
		for i, affix in ipairs(pool) do
			affix.gain = rate({ affix }) - blank
			job.count = i
		end
		table.sort(pool, function(a, b)
			if a.gain ~= b.gain then return a.gain > b.gain end
			return a.name < b.name
		end)

		-- Scores per trade stat, for the search's sort order.
		local weights, seen = {}, {}
		for _, affix in ipairs(pool) do
			if affix.gain > 0.0005 and #affix.stats == 1 then
				local stat = affix.stats[1]
				if not seen[stat.id] and #weights < WEIGHTS then
					seen[stat.id] = true
					weights[#weights + 1] = { id = stat.id, text = affix.name, weight = affix.gain * 1000 / stat.value, gain = affix.gain }
				end
			end
		end

		-- Combinations: affixes boost each other, which adding up single scores can't see.
		job.phase = "combinations"
		job.count, job.total = 0, nil
		local left, candidates = { Prefix = CANDIDATES.Prefix, Suffix = CANDIDATES.Suffix }, {}
		for _, affix in ipairs(pool) do
			if affix.gain > 0.0005 and left[affix.type] > 0 and not lockedGroups[affix.group] then
				left[affix.type] = left[affix.type] - 1
				candidates[#candidates + 1] = affix
			end
		end

		-- Nothing that rolls normally helps: an affix that's only desecrated or corrupted might.
		if #candidates == 0 and #locked == 0 and maxSide > 1 then
			local rare = rarePool(target, level)
			for _, affix in ipairs(rare) do affix.score = rate({ affix }) end
			table.sort(rare, function(a, b)
				if a.score ~= b.score then return a.score > b.score end
				return a.name < b.name
			end)
			local sets, focuses = {}, {}
			for _, affix in ipairs(rare) do
				if #sets < SETS and affix.score - blank > 0.0005 then
					local any = {}
					for i, id in ipairs(affix.ids) do any[i] = { id = id, text = affix.text, min = affix.value } end
					sets[#sets + 1] = { affixes = { { name = affix.name, required = false, rare = true } }, stats = { { id = affix.ids[1], text = affix.text, value = affix.value } }, score = affix.score }
					focuses[#focuses + 1] = { roll = 1, score = affix.score, core = {}, any = any, sources = true }
				end
			end
			refine = function(index, without)
				if not focuses[index] then error("that set of affixes isn't there any more", 0) end
				if #without > 0 then error("pick at least one affix to search for", 0) end
				return { focus = focuses[index] }
			end
			return { sets = sets, weights = {}, blank = blank, focus = focuses[1] }
		end

		local root = { affixes = locked, used = {}, side = side, score = rate(locked) }
		-- The best combination, optionally without one of the affixes.
		local tried = {}
		local function bestCombination(without)
			local beam, best = { root }, nil
			for _ = 1, extra do
				local nextBeam, seenHere = {}, {}
				for _, state in ipairs(beam) do
					for i, affix in ipairs(candidates) do
						if affix ~= without and not state.used[i] and state.side[affix.type] < maxSide then
							local used, ids = { [i] = true }, { i }
							for k in pairs(state.used) do used[k] = true; ids[#ids + 1] = k end
							table.sort(ids)
							local id = table.concat(ids, ",")
							if not seenHere[id] then
								seenHere[id] = true
								if not tried[id] then
									local s = { affixes = { unpack(state.affixes) }, used = used, side = { Prefix = state.side.Prefix, Suffix = state.side.Suffix } }
									s.affixes[#s.affixes + 1] = affix
									s.side[affix.type] = s.side[affix.type] + 1
									s.score = rate(s.affixes)
									tried[id] = s
								end
								nextBeam[#nextBeam + 1] = tried[id]
							end
						end
					end
				end
				if #nextBeam == 0 then break end
				table.sort(nextBeam, function(x, y) return x.score > y.score end)
				beam = { unpack(nextBeam, 1, BEAM) }
				best = beam[1]
			end
			return best or (#locked > 0 and root) or nil
		end

		-- Then the best ones without its most valuable affixes: often a much cheaper way there.
		local picked = { bestCombination() }
		if picked[1] then
			local valuable = {}
			for i in pairs(picked[1].used) do valuable[#valuable + 1] = candidates[i] end
			table.sort(valuable, function(x, y) return x.gain > y.gain end)
			for i = 1, math.min(SETS - 1, #valuable) do
				local other = bestCombination(valuable[i])
				local new = other ~= nil and other ~= root
				for _, s in ipairs(picked) do if s == other then new = false end end
				if new then picked[#picked + 1] = other end
			end
		end

		-- What to search for: affixes and rolls that beat the current item by themselves, going by the
		-- best combination. All but its least valuable affix, plus one of those that can take its place.
		-- Sorted by price, a search that lets worse items through only finds the cheapest of those.
		local function focusAt(affixes, off, roll)
			local kept, last = {}, nil
			for _, affix in ipairs(affixes) do
				if affix.gain and not affix.id and (not last or affix.gain < last.gain) then last = affix end
			end
			if not last then return end
			local function at(affix)
				local lines = {}
				for i, line in ipairs(affix.lines) do lines[i] = scaled(line, roll) end
				return { lines = lines }
			end
			local function value(stat) return tradeValue(scaled(stat.line, roll)) end
			local core, order, groups = {}, {}, {}
			for _, affix in ipairs(affixes) do
				if affix ~= last then
					kept[#kept + 1] = at(affix)
					if affix.group then groups[affix.group] = true end
					for _, stat in ipairs(not affix.id and affix.stats or {}) do
						if not core[stat.id] then
							core[stat.id] = { id = stat.id, text = stat.text, min = 0 }
							order[#order + 1] = core[stat.id]
						end
						core[stat.id].min = core[stat.id].min + value(stat)
					end
				end
			end
			kept[#kept + 1] = at(last)
			local best = rate(kept)
			-- With too little to beat the current item: whatever does about as well.
			local enough = best >= BETTER and BETTER or best * 0.98
			local any = {}
			for _, affix in ipairs(candidates) do
				if #any < ALTERNATIVES and (maxSide > 1 or affix.type == last.type) and not off[affix] and not groups[affix.group] and #affix.stats == 1 and not core[affix.stats[1].id] then
					kept[#kept] = at(affix)
					if affix == last or rate(kept) >= enough then any[#any + 1] = { id = affix.stats[1].id, text = affix.stats[1].text, min = value(affix.stats[1]) } end
				end
			end
			return { roll = roll, score = best, core = order, any = any }
		end
		local function focusOn(affixes, off)
			local first
			for i, roll in ipairs(ROLLS) do
				local focus = focusAt(affixes, off, roll)
				if not focus then return end
				first = first or focus
				if focus.score >= BETTER then
					-- For when there's plenty of those: better ones.
					local more = ROLLS[math.min(#ROLLS, i + 2)]
					return focus, more > roll and focusAt(affixes, off, more) or nil, more < ROLLS[#ROLLS] and focusAt(affixes, off, ROLLS[#ROLLS]) or nil
				end
			end
			-- These alone can't beat the current item, but with an item's other affixes they might.
			return first, focusAt(affixes, off, ROLLS[#ROLLS])
		end
		table.sort(picked, function(a, b) return a.score > b.score end)
		local focus, strict, top
		if picked[1] then focus, strict, top = focusOn(picked[1].affixes, {}) end
		refine = function(index, without)
			local set = picked[index]
			if not set then error("that set of affixes isn't there any more", 0) end
			local off, left = {}, {}
			for _, i in ipairs(without) do
				local affix = set.affixes[i]
				-- Must-haves stay: those are chosen in the form.
				if affix and not affix.id then off[affix] = true end
			end
			for _, affix in ipairs(set.affixes) do if not off[affix] then left[#left + 1] = affix end end
			if #left == 0 then error("pick at least one affix to search for", 0) end
			local newFocus, newStrict, newTop = focusOn(left, off)
			return { focus = newFocus, strict = newStrict, top = newTop }
		end

		local sets = {}
		for i, s in ipairs(picked) do
			local stats, order, names = {}, {}, {}
			for _, affix in ipairs(s.affixes) do
				names[#names + 1] = { name = affix.name, required = affix.id ~= nil, special = affix.special }
				for _, stat in ipairs(affix.stats) do
					-- Two affixes can add to the same stat; the site sees their total.
					if not stats[stat.id] then
						stats[stat.id] = { id = stat.id, text = stat.text, value = 0 }
						order[#order + 1] = stats[stat.id]
					end
					stats[stat.id].value = stats[stat.id].value + stat.value
				end
			end
			for _, affix in ipairs(s.affixes) do
				if affix.id and stats[affix.id] then stats[affix.id].required = affix.min or 0 end
			end
			sets[i] = { affixes = names, stats = order, score = s.score }
		end
		return { sets = sets, weights = weights, blank = blank, focus = focus, strict = strict, top = top }
	end

	-- Highest attributes a listing may ask for: what the character has without the current item,
	-- divided by what its passives do to requirements (Giant's Blood triples them, for example).
	local function requirementLimits(target)
		local limits = {}
		for _, set in ipairs(setsWith(target)) do
			local out = calcSet(target, set, testItem(target, {}))
			local martial = target.base.weapon and out.GlobalWeaponAttributeRequirements
			local mult = martial or out.GlobalItemAttributeRequirements or 1
			if mult <= 0 then mult = 1e-6 end
			for _, attr in ipairs(ATTRIBUTES) do
				local n = math.floor((out[attr] or 0) / mult + 1e-6)
				-- The game rounds the multiplied requirement down.
				while math.floor((n + 1) * mult) <= (out[attr] or 0) and n < 1000 do n = n + 1 end
				-- It has to stay on with every weapon set.
				limits[attr:lower()] = math.min(limits[attr:lower()] or n, n)
			end
		end
		return limits
	end

	function commands.upgradePlan(req)
		ctx.requireLoaded()
		refine = nil
		local target = findSlot(req.slot)
		choose(target, req)
		local goal = req.goal or "damage"
		local keys = skillsFor(target, req.skills, goal)
		local level = build.characterLevel or 100
		if req.unique then
			-- One unique: its affixes are what they are, so there's nothing to work out. Every copy gets rated.
			local kind, found = req.itemType or target.item.type, nil
			for _, u in ipairs(uniquesOf(kind)) do if u.name == req.unique.name and u.base == req.unique.base then found = u end end
			if not found then error("PoB doesn't know that unique", 0) end
			job = nil
			return { plain = true, unique = found, wanted = found.name, skills = labelsOf(keys), keys = keys, query = target.query, category = target.category,
				level = level, limits = {}, needs = {}, current = target.item.name }
		end
		local mustHave = type(req.mustHave) == "table" and req.mustHave or {}
		if req.defences and not req.base then choose(target, req, req.attributes ~= "ignore" and requirementLimits(target) or nil) end
		local needs, reserved = itemNeeds(target, req.resists, req.attributes or "need")
		local limits = requirementLimits(target)
		if target.chosen and req.base and req.attributes ~= "ignore" then
			for _, attr in ipairs(ATTRIBUTES) do
				local asks = target.base.req and target.base.req[attr:lower()] or 0
				if asks > limits[attr:lower()] then
					error(("%s needs %d %s, and you can use items that need up to %d. Pick another base, or set Attributes to ignore"):format(
						req.base, asks, ATTRIBUTE_NAMES[attr], limits[attr:lower()]), 0)
				end
			end
		end
		-- Normal items have no affixes to look for.
		local plain = req.rarity == "normal" or nil
		job = not plain and { count = 0 } or nil
		if job then job.co = coroutine.create(function() return planWork(target, keys, mustHave, level, goal, reserved, req.resists, req.rarity) end) end
		return {
			plain = plain,
			skills = labelsOf(keys), keys = keys, query = target.query, category = target.category,
			level = level, limits = limits, needs = needs, current = target.item.name,
			defences = req.defences, wanted = target.chosen, baseType = target.wantBase, grants = target.wantGrants,
		}
	end

	function commands.upgradeRefine(req)
		if not refine then error("your character was reloaded: press Find upgrades again", 0) end
		job = { count = 0, phase = "combinations" }
		job.co = coroutine.create(function() return refine(req.set, type(req.off) == "table" and req.off or {}) end)
		return {}
	end

	function commands.upgradeStep()
		if not job then error("the search was dropped because your character was reloaded", 0) end
		local stopAt = os.clock() + STEP_MS / 1000
		repeat
			local ok, result = coroutine.resume(job.co)
			if not ok then
				job = nil
				error(result, 0)
			end
			if coroutine.status(job.co) == "dead" then
				result.done, result.evaluations = true, job.evaluations
				job = nil
				return result
			end
		until os.clock() >= stopAt
		return { done = false, phase = job.phase, count = job.count, total = job.total, evaluations = job.evaluations }
	end

	function ctx.characterChanged() job, refine = nil, nil end

	-- -----------------------------------------------------------------------
	-- Listings
	-- -----------------------------------------------------------------------
	-- PoB's own converter for trade API results, called without its request queue.
	local function listingText(entry)
		local requests = { requestQueue = { fetch = {} } }
		common.classes.TradeQueryRequests.FetchResultBlock(requests, "", function(items, err)
			if not items or not items[1] then error(err or "unreadable listing", 0) end
			requests.text = items[1].item_string
		end)
		-- The site lists granted skills apart from the implicits, and PoB's converter skips them.
		local item = entry.item
		if type(item) == "table" and type(item.grantedSkills) == "table" then
			item.implicitMods = item.implicitMods or {}
			for _, grant in ipairs(item.grantedSkills) do
				local text = grant.values and grant.values[1] and grant.values[1][1]
				if text then table.insert(item.implicitMods, 1, { description = "Grants Skill: " .. text }) end
			end
		end
		entry.listing = entry.listing or {}
		entry.listing.price = entry.listing.price or {}
		entry.listing.account = entry.listing.account or {}
		requests.requestQueue.fetch[1].callback(ctx.json.encode({ result = { entry } }))
		return requests.text
	end

	-- For pricing.lua.
	ctx.listingText, ctx.baseGrants, ctx.grantId = listingText, baseGrants, grantId

	function commands.rateListings(req)
		ctx.requireLoaded()
		local target = findSlot(req.slot)
		local goal, resists = req.goal or "damage", req.resists or "ignore"
		local keys = skillsFor(target, req.skills, goal)
		local labels = labelsOf(keys)
		local set = target.weaponSet
		local base = ctx.calc({ weaponSet = set })
		local damage = damageScorer(target, keys)
		local sets = setsWith(target)
		local setBases = {}
		for i, s in ipairs(sets) do setBases[i] = calcSet(target, s) end
		local results = {}
		for i, entry in ipairs(req.listings or {}) do
			local ok, result = pcall(function()
				local raw = req.asText and entry or listingText(entry)
				local item = ctx.pasteForSlot(raw, target.slotName)
				if not item.base then error("PoB doesn't know this item", 0) end
				if not build.itemsTab:IsItemValidForSlot(item, target.slotName) then error("doesn't fit this slot", 0) end
				if req.defences and defencesOf(item.base) ~= req.defences then error("another armour type: " .. tostring(defencesOf(item.base)), 0) end
				local out = calcWith(target, item)
				local skills = {}
				for k, key in ipairs(keys) do
					skills[k] = { key = key, label = labels[k], before = ctx.skillDPS(ctx.baseForEntry(key, set)), after = skillWith(target, item, key) }
				end
				local core = {}
				for _, s in ipairs(ctx.coreStats) do
					core[#core + 1] = { key = s.key, label = s.label, before = base[s.key] or 0, after = out[s.key] or 0 }
				end
				core[#core + 1] = { key = "MovementSpeed", label = "Movement Speed %",
					before = ((base.MovementSpeedMod or 1) - 1) * 100, after = ((out.MovementSpeedMod or 1) - 1) * 100 }
				-- Requirements anywhere on the character: a new item can also take away attributes
				-- that another one needs.
				local missing, attributesKept = {}, true
				local worst = {}
				for k, s in ipairs(sets) do
					local setOut = calcSet(target, s, item)
					for _, attr in ipairs(ATTRIBUTES) do
						local short = shortOf(attr, setOut, setBases[k])
						if short > (worst[attr] and worst[attr].short or 0) then
							worst[attr] = { attr = attr, short = short, set = #sets > 1 and s or nil }
						end
						if (setOut[attr] or 0) < (setBases[k][attr] or 0) then attributesKept = false end
					end
				end
				for _, attr in ipairs(ATTRIBUTES) do missing[#missing + 1] = worst[attr] end
				-- Sceptres have Spirit, which running auras and minions may need.
				local free = out.SpiritUnreserved or 0
				if free < 0 and (base.SpiritUnreserved or 0) >= 0 then
					missing[#missing + 1] = { attr = "Spirit", short = math.ceil(-free) }
				end
				-- Skills that come and go with the item. New ones aren't in the numbers.
				local gains, loses = {}, {}
				swapped(target, item, function(lost) for _, name in pairs(lost) do loses[#loses + 1] = name end end)
				for _, grant in ipairs(item.grantedSkills or {}) do
					local had = false
					for _, old in ipairs(target.item.grantedSkills or {}) do had = had or old.skillId == grant.skillId end
					local skill = data.skills[grant.skillId]
					if not had and skill then gains[#gains + 1] = skill.name end
				end
				local level = item.requirements and item.requirements.level or 0
				-- Resistances, uncapped: what there is to move around.
				local kept, net, changes = true, 0, {}
				for _, element in ipairs({ "Fire", "Cold", "Lightning", "Chaos" }) do
					local change = resistTotal(out, element) - resistTotal(base, element)
					if element ~= "Chaos" then net = net + change end
					if math.abs(change) >= 0.5 then changes[#changes + 1] = { label = element, change = change } end
					if resists == "keep" and (out[element .. "Resist"] or 0) < (base[element .. "Resist"] or 0) - 0.5 then kept = false end
				end
				if resists == "total" and net < -0.5 then kept = false end
				local dps = #keys > 0 and damage(item) or 1
				local before = base.TotalEHP or 0
				local after = out.TotalEHP or 0
				if resists ~= "keep" then after = evenedOut(target, item, base, out) end
				local ehp = before > 0 and after / before or 1
				return { score = goalScore(goal, dps, ehp), damage = dps, defence = ehp,
					ehp = { before = before, after = after, now = out.TotalEHP or 0 },
					resists = { kept = kept, net = net, changes = changes },
					skills = skills, core = core, missing = missing, gains = gains, loses = loses,
					attributesKept = req.attributes ~= "keep" or attributesKept,
					level = level > (build.characterLevel or 100) and level or nil }
			end)
			results[i] = ok and result or { error = tostring(result):gsub("^.-:%d+: ", "") }
			if not ok then results[i].error = tostring(results[i].error) end
		end
		return { results = results }
	end
end
