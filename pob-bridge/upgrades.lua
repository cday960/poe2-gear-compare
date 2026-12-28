-- Upgrade finder: works out which affixes and combinations of affixes help the character most in
-- one slot, and rates real trade listings. No network access: the app does the searching.
--
--   {"cmd":"upgradeSlots"}
--   {"cmd":"upgradePlan","slot":"Weapon 2","weaponSet":1,"skills":["7:1:1"],"mustHave":[{"id":"explicit.stat_123","min":3}]}
--        "goal":"damage" | "defence" | "both", "resists":"keep" | "total" | "ignore",
--        "attributes":"need" | "keep" | "ignore"  (default: damage, ignore, need)
--       then {"cmd":"upgradeStep"} until "done": the work is split up so comparisons still get
--       answered in between. The last step returns "sets" (affix combinations worth searching for).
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
	local WEIGHTS = 12                            -- single affix scores returned, to show

	local job -- plan in progress; dropped when the character changes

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
				local query, category = tradeHelpers.getTradeCategory(base, item)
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
		error("nothing is equipped in " .. tostring(name))
	end

	local function affixText(entry)
		return (entry.tradeMod.text:gsub("%s*%(Local%)", ""))
	end

	function commands.upgradeSlots()
		ctx.requireLoaded()
		local slots, affixes = {}, {}
		local sets = {}
		for _, s in ipairs(searchableSlots()) do if s.weaponSet then sets[s.weaponSet] = true end end
		local several = next(sets, next(sets)) ~= nil
		for _, s in ipairs(searchableSlots()) do
			slots[#slots + 1] = {
				slot = s.slotName,
				label = s.weaponSet and several and ("%s (Set %d)"):format(s.base, s.weaponSet) or s.base,
				weaponSet = s.weaponSet,
				item = s.item.name,
				type = s.item.type,
				category = s.category,
			}
			if not affixes[s.category] then
				local list = {}
				for _, entry in pairs(queryMods.Explicit) do
					local range = entry[s.category]
					if range then
						list[#list + 1] = { id = entry.tradeMod.id, text = affixText(entry), min = range.min, max = range.max }
					end
				end
				table.sort(list, function(a, b) return a.text < b.text end)
				affixes[s.category] = list
			end
		end
		return { slots = slots, affixes = affixes }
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
		if #keys == 0 and goal ~= "defence" then error("none of your skills does damage with this weapon set") end
		return keys
	end

	local function labelsOf(keys)
		local labels, list = {}, {}
		for _, e in ipairs(ctx.listEntries()) do labels[e.key] = e.label end
		for i, key in ipairs(keys) do list[i] = labels[key] or key end
		return list
	end

	-- Average DPS change over the skills, as a ratio: 1 = same as now.
	local function damageScorer(target, keys)
		return function(item)
			local sum, n = 0, 0
			for _, key in ipairs(keys) do
				local before = ctx.skillDPS(ctx.baseForEntry(key, target.weaponSet))
				if before > 0 then
					local after = ctx.skillDPS(ctx.calcEntry(key, { repSlotName = target.slotName, repItem = item, weaponSet = target.weaponSet }))
					sum, n = sum + after / before, n + 1
				end
			end
			return n > 0 and sum / n or 0
		end
	end

	local function calcWith(target, item)
		return ctx.calc({ repSlotName = target.slotName, repItem = item, weaponSet = target.weaponSet })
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
		return ctx.calc({ repSlotName = item and target.slotName, repItem = item, weaponSet = set or nil })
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
		if not list or extra then error("PoB can't read: " .. line) end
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
		return new("Item"):Item("Rarity: RARE\nUpgrade Test\n" .. target.item.baseName .. "\nQuality: 20\nImplicits: 0\n" .. table.concat(lines, "\n"))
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

	local function entryFor(hash)
		return queryMods.Explicit[tostring(hash)] or queryMods.Explicit[hash]
	end

	-- One candidate per affix group, at a good but findable tier: the second best at this level.
	local function affixPool(target, level)
		local tags = target.item.base.tags
		local groups = {}
		for _, mod in pairs(data.itemMods.Item) do
			if CANDIDATES[mod.type] and (mod.level or 0) <= level and mod.weightKey and mod.tradeHashes then
				for i, key in ipairs(mod.weightKey) do
					if tags[key] then
						if mod.weightVal[i] > 0 then
							groups[mod.group] = groups[mod.group] or {}
							table.insert(groups[mod.group], mod)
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
			local affix = { type = mod.type, group = group, lines = {}, stats = {} }
			for hash, lines in pairs(mod.tradeHashes) do
				local entry = entryFor(hash)
				for _, line in ipairs(lines) do
					local text = average(line)
					affix.lines[#affix.lines + 1] = text
					if entry and entry[target.category] then
						affix.stats[#affix.stats + 1] = { id = entry.tradeMod.id, text = affixText(entry), value = tradeValue(text) }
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
			local range = entry[target.category]
			if entry.tradeMod.id == want.id and range then
				local value = math.max(want.min or 0, math.ceil((range.min + range.max) / 2))
				local text = affixText(entry)
				local line = text:gsub("%+?#", (text:find("+#", 1, true) or entry.usePositiveSign) and "+" .. value or tostring(value))
				return { name = line, lines = { line }, stats = { { id = want.id, text = text, value = value } }, id = want.id, min = want.min }
			end
		end
		error("that affix can't appear on this item type")
	end

	-- What the new item has to bring so that nothing is lost: resistances (depending on what the
	-- user wants) and attributes that the other gear and gems need. As trade site totals.
	local function itemNeeds(target, resists, attributes)
		local base = ctx.calc({ weaponSet = target.weaponSet })
		-- Its own requirements don't count: those are limited separately.
		local without = calcWith(target, testItem(target, { "100% reduced Attribute Requirements" }))
		-- The runes in the current item are copied to the new one.
		local runes = { Fire = 0, Cold = 0, Lightning = 0, Chaos = 0 }
		for _, mod in ipairs(target.item.runeModLines or {}) do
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
				for _, mod in ipairs(target.item.runeModLines or {}) do
					local amount, kind = mod.line:match("^%+(%d+) to (.+)$")
					if amount and (kind:find(name) or kind == "all Attributes") then runeAmount = runeAmount + tonumber(amount) end
				end
				need(name:lower(), name, (most[attr] or 0) - runeAmount, 30)
			end
		end
		return needs, suffixes
	end

	local function planWork(target, keys, mustHave, level, goal, reserved)
		local damage = damageScorer(target, keys)
		local evaluations = 0
		local base = ctx.calc({ weaponSet = target.weaponSet })
		-- Other gear or the needs above take care of the resistances the current item has, so
		-- affixes are judged with those in place.
		local resistLines = {}
		if goal ~= "damage" then
			local without = calcWith(target, testItem(target, {}))
			for _, element in ipairs({ "Fire", "Cold", "Lightning", "Chaos" }) do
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
		for _, want in ipairs(mustHave) do
			local affix = lockedAffix(target, want, pool)
			if not (affix.group and lockedGroups[affix.group]) then
				locked[#locked + 1] = affix
				if affix.group then lockedGroups[affix.group] = true end
				if affix.type then side[affix.type] = side[affix.type] + 1 end
			end
		end
		if side.Prefix > MAX_SIDE or side.Suffix > MAX_SIDE then
			error("no item can have all of those affixes: at most 3 prefixes and 3 suffixes")
		end

		-- Leave room for the resistances and attributes the item has to have.
		local extra = math.max(1, math.min(EXTRA, 4 - reserved))
		side.Suffix = math.max(side.Suffix, math.min(MAX_SIDE, side.Suffix + reserved))

		-- Score single affixes on a blank item: that ranks listings better than on the current one.
		local blank = rate({})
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

		local root = { affixes = locked, used = {}, side = side, score = rate(locked) }
		-- The best combination, optionally without one of the affixes.
		local tried = {}
		local function bestCombination(without)
			local beam, best = { root }, nil
			for _ = 1, extra do
				local nextBeam, seenHere = {}, {}
				for _, state in ipairs(beam) do
					for i, affix in ipairs(candidates) do
						if affix ~= without and not state.used[i] and state.side[affix.type] < MAX_SIDE then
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

		local sets = {}
		for i, s in ipairs(picked) do
			local stats, order, names = {}, {}, {}
			for _, affix in ipairs(s.affixes) do
				names[#names + 1] = affix.name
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
		table.sort(sets, function(a, b) return a.score > b.score end)
		return { sets = sets, weights = weights, blank = blank }
	end

	-- Highest attributes a listing may ask for: what the character has without the current item,
	-- divided by what its passives do to requirements (Giant's Blood triples them, for example).
	local function requirementLimits(target)
		local limits = {}
		for _, set in ipairs(setsWith(target)) do
			local out = calcSet(target, set, testItem(target, {}))
			local martial = target.item.base.weapon and out.GlobalWeaponAttributeRequirements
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
		local target = findSlot(req.slot)
		local goal = req.goal or "damage"
		local keys = skillsFor(target, req.skills, goal)
		local level = build.characterLevel or 100
		local mustHave = type(req.mustHave) == "table" and req.mustHave or {}
		local needs, reserved = itemNeeds(target, req.resists, req.attributes or "need")
		job = { count = 0 }
		job.co = coroutine.create(function() return planWork(target, keys, mustHave, level, goal, reserved) end)
		return {
			skills = labelsOf(keys), keys = keys, query = target.query, category = target.category,
			level = level, limits = requirementLimits(target), needs = needs, current = target.item.name,
		}
	end

	function commands.upgradeStep()
		if not job then error("the search was dropped because your character was reloaded") end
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

	function ctx.characterChanged() job = nil end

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
		entry.listing = entry.listing or {}
		entry.listing.price = entry.listing.price or {}
		entry.listing.account = entry.listing.account or {}
		requests.requestQueue.fetch[1].callback(ctx.json.encode({ result = { entry } }))
		return requests.text
	end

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
				local function override() return { repSlotName = target.slotName, repItem = item, weaponSet = set } end
				local out = ctx.calc(override())
				local skills = {}
				for k, key in ipairs(keys) do
					skills[k] = { key = key, label = labels[k], before = ctx.skillDPS(ctx.baseForEntry(key, set)), after = ctx.skillDPS(ctx.calcEntry(key, override())) }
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
					skills = skills, core = core, missing = missing,
					attributesKept = req.attributes ~= "keep" or attributesKept,
					level = level > (build.characterLevel or 100) and level or nil }
			end)
			results[i] = ok and result or { error = tostring(result):gsub("^.-:%d+: ", "") }
			if not ok then results[i].error = tostring(results[i].error) end
		end
		return { results = results }
	end
end
