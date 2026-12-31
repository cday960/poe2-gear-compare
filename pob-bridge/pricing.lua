-- Price check: turns an item into the traits buyers compare, with how rare each roll is.
-- No network access: the app does the searching.
--
--   {"cmd":"priceItem","itemText":"Item Class: ..."}
--   {"cmd":"priceListings","listings":[<trade API entries>]}   the same traits for things that are for sale
--   {"cmd":"priceStats"}   every stat the site can search for
--
-- A trait is what the item has of one thing. Local weapon and armour affixes are one total (physical
-- DPS, Evasion), and so are the elemental resistances: nobody pays for which affix it came from.
--   key         the same on every item
--   ids         trade site stats, any of them; or prop: the site's filter for a total
--   value, text ("#% increased Mana Regeneration Rate")
--   weight      how much it says about the item: log2 of how rare the roll is
--   oneIn       one in so many affixes rolls this well, or better
--   tier, tiers 1 is the best
--   floor       uniques: what to measure the roll from, a bit below the worst one
return function(commands, ctx)
	local tradeHelpers = LoadModule("Classes/TradeHelpers")
	local buySimilar = LoadModule("Classes/CompareBuySimilar")
	local ok, affixWeights = pcall(dofile, ctx.dir .. "affix-weights.lua")
	if not ok then affixWeights = {} end

	local ELEMENTAL = "pseudo.pseudo_total_elemental_resistance"
	local CHAOS = "pseudo.pseudo_total_chaos_resistance"
	local UNKNOWN = 1000 -- weight of an affix the estimates don't have
	local SPECIAL = 9    -- for what normal affixes can't give: corruption, Breach, desecration
	local PLAIN = 3      -- affixes of a unique PoB has no rolls for
	local ATTRIBUTES = { "str", "dex", "int" }

	-- Slot names for PoB's list of trade site categories.
	local function categoryOf(item)
		local kind = item.type
		-- PoB would search for flasks.
		if kind == "Charm" then return end
		if kind == "Ring" then return (ctx.tradeCategory("Ring 1", item)) end
		if kind == "Jewel" then return (ctx.tradeCategory("Jewel", item)) end
		local query = ctx.tradeCategory(kind, item)
		-- Sceptres, wands and staves have no weapon data in PoB. Its list gives nothing for what isn't held.
		if not query then query = ctx.tradeCategory("Weapon 1", item) end
		return query
	end

	-- Text of the site's stats: that's where it says which are local.
	local siteText
	local function textOf(id)
		if not siteText then
			siteText = {}
			for _, group in ipairs(LoadModule("Data/TradeSiteStats.lua")) do
				for _, entry in ipairs(group.entries) do siteText[entry.id] = entry.text end
			end
		end
		return siteText[id]
	end

	-- -----------------------------------------------------------------------
	-- How rare a roll is
	-- -----------------------------------------------------------------------
	local estimates = {}
	-- For types the estimates leave out, like two-handed swords: the same affix on something else.
	local elsewhere = {}
	for _, weights in pairs(affixWeights) do
		for weight, names in pairs(weights) do
			for _, name in ipairs(names) do elsewhere[name] = math.max(elsewhere[name] or 0, weight) end
		end
	end
	-- "affix|level" -> weight, for this item type.
	local function estimatesFor(base)
		local kind = base.type
		if kind == "Jewel" then kind = "Jewel/" .. base.name
		elseif base.armour and not affixWeights[kind] then
			local attributes = {}
			for _, attr in ipairs(ATTRIBUTES) do if base.req and (base.req[attr] or 0) > 0 then attributes[#attributes + 1] = attr end end
			kind = kind .. "/" .. table.concat(attributes, "_")
		end
		if not estimates[kind] then
			estimates[kind] = {}
			for weight, names in pairs(affixWeights[kind] or {}) do
				for _, name in ipairs(names) do estimates[kind][name] = weight end
			end
		end
		return estimates[kind]
	end

	-- Lowest and highest roll in "+(5-8) to Strength"; for "Adds (1-2) to (5-6)" of the middle.
	local function rangeOf(line)
		local low, high, count = 0, 0, 0
		for from, to in line:gsub("(%d)%-(%d)", "%1~%2"):gsub("[%(%)]", ""):gmatch("(%-?%d+%.?%d*)~?(%-?%d*%.?%d*)") do
			from = tonumber(from)
			to = tonumber(to) or from
			low, high, count = low + math.abs(from), high + math.abs(to), count + 1
			if not line:find("^Adds") or count == 2 then break end
		end
		if count == 0 then return end
		low, high = low / count, high / count
		return math.min(low, high), math.max(low, high)
	end

	local pools = {}
	-- What can roll on a base: stat hash -> its tiers, and the weight of all prefixes and suffixes.
	local function poolOf(item)
		local base = item.base
		if pools[base] then return pools[base] end
		local pool = { stats = {}, total = { Prefix = 0, Suffix = 0 } }
		pools[base] = pool
		local known = estimatesFor(base)
		for _, mod in pairs(item.affixes or {}) do
			if pool.total[mod.type] and type(mod.tradeHashes) == "table" and item:GetModSpawnWeight(mod) > 0 then
				local weight = known[(mod.affix or "") .. "|" .. (mod.level or 0)] or elsewhere[(mod.affix or "") .. "|" .. (mod.level or 0)] or UNKNOWN
				pool.total[mod.type] = pool.total[mod.type] + weight
				for hash, lines in pairs(mod.tradeHashes) do
					local low, high = rangeOf(lines[1] or "")
					if low then
						local list = pool.stats[tostring(hash)] or {}
						pool.stats[tostring(hash)] = list
						list[#list + 1] = { low = low, high = high, weight = weight, side = mod.type, group = mod.group }
					end
				end
			end
		end
		return pool
	end

	-- "+(50-70)% to X" and "+66% to X" both become "#% to X".
	local function template(line)
		return (line:gsub("%b{}", ""):gsub("%(%-?[%d%.]+%-%-?[%d%.]+%)", "#"):gsub("[%+%-]?%d+%.?%d*", "#"):gsub("[%+%-]#", "#"):lower())
	end
	local uniqueRolls
	-- Every line a unique can have: name -> template -> { low, high } of each version of it.
	local function rollsOf(item)
		if not uniqueRolls then
			uniqueRolls = {}
			for _, list in pairs(data.uniques) do
				for _, raw in pairs(list) do
					if type(raw) == "string" then
						local name = raw:match("^%s*([^\n]+)")
						local lines = uniqueRolls[name] or {}
						uniqueRolls[name] = lines
						for line in raw:gmatch("[^\n]+") do
							local low, high = rangeOf((line:gsub("%b{}", "")))
							if low then
								local key = template(line)
								lines[key] = lines[key] or {}
								table.insert(lines[key], { low = low, high = high })
							end
						end
					end
				end
			end
		end
		return uniqueRolls[item.title or item.name or ""]
	end

	-- A unique's affixes are always the same, so only how well they rolled matters. One that can't
	-- roll says nothing: every copy has it.
	local function rollOf(item, line, value)
		local rolls = rollsOf(item)
		local ranges = rolls and rolls[template(line)]
		if not ranges or not value then return { weight = PLAIN } end
		value = math.abs(value)
		-- Older versions can have other rolls, and a base can have the same affix. The nearest, or the last of those that fit.
		local range, nearest = nil, math.huge
		for _, r in ipairs(ranges) do
			local off = math.max(r.low - value, value - r.high, 0)
			if off <= nearest then range, nearest = r, off end
		end
		if range.low == range.high and value == range.low then return { weight = 0 } end
		local step = range.high % 1 == 0 and range.low % 1 == 0 and 1 or 0
		local width = math.max(range.high - range.low + step, 0.01)
		-- Quality and corruption can take it past the best roll.
		local better = math.max(math.min((range.high - value + step) / width, 1), 0.5 / math.max(width, 1))
		return { weight = math.max(0.5, -math.log(better) / math.log(2)), oneIn = math.floor(1 / better + 0.5), floor = range.low - (range.high - range.low) / 2 }
	end

	local function rarityOf(item, ids, value, line)
		if item.rarity == "UNIQUE" or item.rarity == "RELIC" then return rollOf(item, line, value) end
		local tiers
		for _, id in ipairs(ids) do tiers = tiers or poolOf(item).stats[id:match("stat_(%d+)") or ""] end
		if not tiers or not value then return { weight = SPECIAL, special = true } end
		value = math.abs(value)
		local hits, least, groups = 0, math.huge, {}
		local total = poolOf(item).total[tiers[1].side]
		for _, t in ipairs(tiers) do
			local share = value <= t.low and 1 or value > t.high and 0 or t.high == t.low and 1 or (t.high - value) / (t.high - t.low)
			hits = hits + t.weight * share
			least = math.min(least, t.weight)
			groups[t.group] = (groups[t.group] or 0) + 1
		end
		-- The best roll, or more than one affix can give.
		hits = math.max(hits, least * 0.1)
		local main
		for name, count in pairs(groups) do if not main or count > groups[main] or count == groups[main] and name < main then main = name end end
		local tier = 1
		for _, t in ipairs(tiers) do if t.group == main and t.low > value then tier = tier + 1 end end
		local oneIn = math.max(1, total / hits)
		return { weight = math.max(0.5, math.log(oneIn) / math.log(2)), oneIn = math.floor(oneIn + 0.5), tier = math.min(tier, groups[main]), tiers = groups[main] }
	end

	-- -----------------------------------------------------------------------
	-- Traits
	-- -----------------------------------------------------------------------
	-- "+30% to Fire and Cold Resistances", "+12% to all Elemental Resistances": how much of each kind.
	local function resistances(line)
		local value, what = line:match("^([%+%-]?%d+%.?%d*)%% to (.-) Resistances?$")
		if not value then return end
		value = tonumber((value:gsub("%+", "")))
		if what == "all Elemental" then return value * 3, 0 end
		if what == "all" then return value * 3, value end
		local elemental, chaos = 0, 0
		for name in what:gmatch("%a+") do
			if name == "Fire" or name == "Cold" or name == "Lightning" then elemental = elemental + value
			elseif name == "Chaos" then chaos = chaos + value
			elseif name ~= "and" then return end
		end
		return elemental, chaos
	end

	local ELEMENTS = { Fire = "fire", Cold = "cold", Lightning = "lightning" }
	local STATS = { Strength = "strength", Dexterity = "dexterity", Intelligence = "intelligence" }
	local PLAIN_TOTALS = {
		{ "^[%+%-]?([%d%.]+) to maximum Life$", "total_life" },
		{ "^[%+%-]?([%d%.]+) to maximum Mana$", "total_mana" },
		{ "^[%+%-]?([%d%.]+) to maximum Energy Shield$", "total_energy_shield" },
		{ "^([%d%.]+)%% increased maximum Energy Shield$", "increased_energy_shield" },
		{ "^([%d%.]+)%% increased Movement Speed$", "increased_movement_speed" },
	}
	-- What a line adds to the site's pseudo totals: calls add(name, amount, whole).
	-- whole: the total has everything the line gives, so it can take the line's place.
	local function addTotals(line, add)
		for _, t in ipairs(PLAIN_TOTALS) do
			local value = line:match(t[1])
			if value then return add(t[2], tonumber(value) * (line:sub(1, 1) == "-" and -1 or 1), true) end
		end
		local sign, value, what = line:match("^([%+%-]?)([%d%.]+)%%? to (.+)$")
		if not value then return end
		value = tonumber(value) * (sign == "-" and -1 or 1)
		if what == "all Attributes" then what = "Strength, Dexterity and Intelligence" end
		local names, kinds = {}, what:gsub(" Resistances?$", "")
		if kinds ~= what then
			if kinds == "all Elemental" then kinds = "Fire, Cold and Lightning" elseif kinds == "all" then kinds = "Fire, Cold, Lightning and Chaos" end
			for name in kinds:gmatch("%a+") do
				if name ~= "and" then
					if not ELEMENTS[name] and name ~= "Chaos" then return end
					names[#names + 1] = name
				end
			end
			for _, name in ipairs(names) do
				add("total_" .. name:lower() .. "_resistance", value, false)
				add("total_resistance", value, false)
			end
			return
		end
		for name in what:gmatch("%a+") do
			if name ~= "and" then
				if not STATS[name] then return end
				names[#names + 1] = name
			end
		end
		for _, name in ipairs(names) do
			add("total_" .. STATS[name], value, #names == 1)
			add("total_attributes", value, true)
		end
	end

	ctx.addTotals = addTotals

	-- An affix on a weapon or armour that is part of its own damage or defences reads exactly like this.
	-- The site marks only some of them as "(Local)".
	local PROPS = {
		weapon = {
			{ prop = "pdps", text = "Physical DPS", stat = "PhysicalDPS", from = { "increased Physical Damage$", "^Adds %S+ to %S+ Physical Damage$", "increased Attack Speed$" } },
			{ prop = "edps", text = "Elemental DPS", stat = "ElementalDPS", from = { "^Adds %S+ to %S+ Fire Damage$", "^Adds %S+ to %S+ Cold Damage$", "^Adds %S+ to %S+ Lightning Damage$", "increased Attack Speed$" } },
		},
		armour = {
			{ prop = "ar", text = "Armour", stat = "Armour", from = { "increased Armour$", "increased Armour and", "to Armour$" } },
			{ prop = "ev", text = "Evasion", stat = "Evasion", from = { "increased Evasion", "increased Armour and Evasion", "increased Armour, Evasion", "to Evasion Rating$" } },
			{ prop = "es", text = "Energy Shield", stat = "EnergyShield", from = { "increased Energy Shield$", "increased %a+ and Energy Shield$", "increased Evasion Rating and Energy Shield$", "Evasion and Energy Shield$", "to maximum Energy Shield$" } },
		},
	}
	local function madeOf(prop, line)
		for _, pattern in ipairs(prop.from) do if line:find(pattern) then return true end end
		return false
	end

	local function traitsOf(item)
		local list, byKey = {}, {}
		-- For stats the user adds: what each affix gives, and the totals.
		--   ids, value; keys: the traits it's already part of
		local parts, totals = {}, {}
		local function total(name, amount, key)
			local id = "pseudo.pseudo_" .. name
			local t = totals[id]
			if not t then
				t = { ids = { id }, value = 0, keys = {} }
				totals[id] = t
				parts[#parts + 1] = t
			end
			t.value = t.value + amount
			if key and not isValueInArray(t.keys, key) then t.keys[#t.keys + 1] = key end
		end
		local function add(trait)
			local had = byKey[trait.key]
			if had then
				had.value = (had.value or 0) + (trait.value or 0)
				had.weight = had.weight + trait.weight
				had.oneIn, had.tier, had.tiers, had.floor = nil, nil, nil, nil
			else
				list[#list + 1] = trait
				byKey[trait.key] = trait
			end
		end
		local caster = not item.weaponData or item.type == "Wand" or item.type == "Staff" or item.type == "Sceptre"
		local data = item.base.weapon and not caster and item.weaponData[1] or item.base.armour and item.armourData
		local props = data and PROPS[item.base.weapon and "weapon" or "armour"] or {}
		local fromAffixes = {} -- weight of the local affixes behind each total

		local sources = { { type = "explicit", list = item.explicitModLines }, { type = "implicit", list = item.implicitModLines }, { type = "enchant", list = item.enchantModLines } }
		for _, source in ipairs(sources) do
			for _, entry in ipairs(buySimilar.addModEntries(item, { source })) do
				local line = StripEscapes(entry.formattedLines[1] or "")
				local fire, chaos = resistances(line)
				-- Two affixes that add up are one entry; each line has its own part of it.
				if fire then
					fire, chaos = 0, 0
					for _, l in ipairs(entry.formattedLines) do
						local e, c = resistances(StripEscapes(l))
						fire, chaos = fire + (e or 0), chaos + (c or 0)
					end
				end
				-- What every item of the base has says nothing, but it does count for the total.
				local rarity = source.type == "explicit" and rarityOf(item, entry.tradeIds, entry.value, line) or { weight = source.type == "enchant" and SPECIAL or 0 }
				-- Copies of a unique also differ in how well the base rolled.
				local rolled = source.type == "implicit" and (item.rarity == "UNIQUE" or item.rarity == "RELIC") and entry.tradeIds[1] and rollOf(item, line, entry.value)
				if rolled and rolled.floor then rarity = rolled end
				-- The base's own affix is listed too, but only asked for if the user wants it.
				local implicit = source.type == "implicit" and entry.tradeIds[1] and entry.value and true or nil
				local text = entry.tradeIds[1] and textOf(entry.tradeIds[1]) or line
				local ids = {}
				for _, id in ipairs(entry.tradeIds) do ids[#ids + 1] = id end
				table.sort(ids)
				-- No ids: the site can only show this one, not search for it.
				local key = ids[1] and table.concat(ids, "|") or tradeHelpers.modLineTemplate(line)
				if ids[1] then parts[#parts + 1] = { ids = ids, value = entry.value and (entry.invert and -entry.value or entry.value), keys = { key } } end
				for _, l in ipairs(entry.formattedLines) do
					addTotals(StripEscapes(l), function(name, amount, whole) total(name, amount, whole and key or nil) end)
				end
				if fire and fire ~= 0 then total("total_resistance", 0, "elemental") end
				if fire and chaos ~= 0 then
					total("total_resistance", 0, "chaos")
					total("total_chaos_resistance", 0, "chaos")
				end
				if fire then
					local both = fire ~= 0 and chaos ~= 0 and 2 or 1
					if fire ~= 0 then add({ key = "elemental", ids = { ELEMENTAL }, value = fire, text = "Total Elemental Resistance", weight = rarity.weight / both, oneIn = rarity.oneIn, tier = rarity.tier, tiers = rarity.tiers }) end
					if chaos ~= 0 then add({ key = "chaos", ids = { CHAOS }, value = chaos, text = "Total Chaos Resistance", weight = rarity.weight / both, oneIn = rarity.oneIn, tier = rarity.tier, tiers = rarity.tiers }) end
				-- PoB takes "Int: 64" from an item's requirements for an affix.
				elseif (source.type ~= "implicit" or implicit) and not line:find("^%a+: %d+$") then
					local parts = {}
					for _, p in ipairs(props) do if madeOf(p, line) and (data[p.stat] or 0) > 0 then parts[#parts + 1] = p end end
					-- Attack speed helps each kind of damage by as much as there is of it.
					local whole = 0
					for _, p in ipairs(parts) do whole = whole + data[p.stat] end
					for _, p in ipairs(parts) do fromAffixes[p.prop] = (fromAffixes[p.prop] or 0) + rarity.weight * data[p.stat] / whole end
					if #parts == 0 then
						if implicit and rarity.weight > 0 and not rarity.floor then rarity = { weight = 0 } end
						add({ key = key, ids = ids, value = entry.value, negative = entry.invert or nil,
							text = (text:gsub("%s*%(Local%)", "")) .. (implicit and " (implicit)" or ""), implicit = implicit, floor = rarity.floor, weight = rarity.weight, oneIn = rarity.oneIn, tier = rarity.tier, tiers = rarity.tiers, special = rarity.special })
					end
				end
			end
		end
		for _, p in ipairs(props) do
			if (data[p.stat] or 0) > 0 then
				-- The other kind of damage on a weapon is only worth mentioning when an affix adds it.
				add({ key = p.prop, prop = p.prop, value = math.floor(data[p.stat] * 10 + 0.5) / 10, text = p.text, weight = fromAffixes[p.prop] or 0 })
			end
		end
		local grants = ctx.baseGrants(item.base)
		if grants and ctx.grantId(grants) then
			add({ key = "skill", ids = { ctx.grantId(grants) }, value = 1, text = "Grants " .. grants, weight = 5 })
		end
		-- "To all" is as much as the least of them.
		local function least(name, from, suffix)
			local value, count = math.huge, 0
			for _, what in pairs(from) do
				local t = totals["pseudo.pseudo_total_" .. what .. suffix]
				value = math.min(value, t and t.value or 0)
				if t and t.value > 0 then count = count + 1 end
			end
			if value > 0 then total(name, value) end
			return count
		end
		least("total_all_attributes", STATS, "")
		local elements = least("total_all_elemental_resistances", ELEMENTS, "_resistance")
		if elements > 0 then total("count_elemental_resistances", elements) end
		local chaosTotal = totals[CHAOS]
		if chaosTotal and chaosTotal.value > 0 then elements = elements + 1 end
		if elements > 0 then total("count_resistances", elements) end
		if byKey.elemental then parts[#parts + 1] = { ids = { ELEMENTAL }, value = byKey.elemental.value, keys = { "elemental" } } end
		table.sort(list, function(a, b)
			if a.weight ~= b.weight then return a.weight > b.weight end
			return a.key < b.key
		end)
		return list, parts
	end

	local function read(raw)
		local item = new("Item"):Item(raw)
		if not item.base then error("Path of Building doesn't know this item", 0) end
		item:NormaliseQuality()
		item:BuildModList()
		return item
	end

	-- For armour: the attributes its kind needs, which is how the site tells them apart.
	local function kindOf(item)
		if not item.base.armour then return end
		local has = {}
		for _, attr in ipairs(ATTRIBUTES) do has[attr] = item.base.req and (item.base.req[attr] or 0) > 0 or false end
		return has
	end

	function commands.priceItem(req)
		local item = read(req.itemText)
		local query = categoryOf(item)
		if not query then error("Only gear and jewels can be price checked so far", 0) end
		if req.itemText:find("\nUnidentified") then error("Identify the item first", 0) end
		local traits, parts = traitsOf(item)
		return {
			name = item.title or item.name, base = item.baseName, type = item.type, rarity = item.rarity,
			level = item.itemLevel, corrupted = item.corrupted or false, query = query, kind = kindOf(item), traits = traits, parts = parts,
		}
	end

	-- Every stat the site can search for: { id, text }.
	function commands.priceStats()
		textOf("")
		local stats = {}
		for id, text in pairs(siteText) do stats[#stats + 1] = { id, text } end
		table.sort(stats, function(a, b) return a[1] < b[1] end)
		return { stats = stats }
	end

	function commands.priceListings(req)
		local results = {}
		for i, entry in ipairs(req.listings or {}) do
			local fine, result = pcall(function()
				local traits, parts = traitsOf(read(ctx.listingText(entry)))
				return { traits = traits, parts = parts }
			end)
			results[i] = fine and result or { error = (tostring(result):gsub("^.-:%d+: ", "")) }
		end
		return { results = results }
	end
end
