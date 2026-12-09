-- The agents board: one Tern canvas, updated from collect.ts (every 5 s) and `omp usage --json` (every 60 s).
-- Pure decisions live in lib/ (tested with the luau CLI). Never write inside this folder: Tern reloads the plugin
-- when a file here changes. Logs go to ~/.agent-workspace/dashboard/, where ./setup dashboard on records the tool paths.
local tern = require("tern")
local limits = require("./lib/limits")
local guard = require("./lib/guard")
local paths = require("./lib/paths")
local safe = require("./lib/safe")
local sessions = require("./lib/sessions")

local HOME = tern.getenv("HOME") or ""
local STATE = HOME .. "/.agent-workspace/dashboard"
local PLUGIN = tern.plugin.dir
local ROOT = paths.workspaceRoot(PLUGIN) or PLUGIN
local TITLE = "agent-workspace · mission control"
local DAY = 86400000
local HOUR = 3600000
local LONG_RUN = 20 * 60000 -- a subagent running longer than this is "running long"
local WINDOW = 2 * HOUR -- subagent timeline span

local col: any = nil -- collector output
local usage: any = nil -- omp usage --json
local selected: string? = nil
local showAllIdle = false
local groupBy = "project" -- or "state"
local viewMode = "table" -- table | cards | roles | sessions
local sessDays = 7 -- sessions view window: 1 | 7 | 30
local showDone = false
local classifying: { [string]: boolean } = {}
local classifyErr: { [string]: boolean } = {}
local pending = { short = nil :: number?, week = nil :: number? }
local confirmSave = false -- SAVE asks once before it runs ./setup routing limits
local saveMsg: string? = nil
local started = false
local looping = false

-- ./setup dashboard on writes the absolute paths of bun, omp and tern: Tern.app's PATH has none of them.
local function loadConfig(): any
	local ok, v = pcall(function()
		return tern.json.decode(tern.fs.read(STATE .. "/config.json", 65536))
	end)
	return if ok and type(v) == "table" and v.bun and v.omp then v else nil
end
local config: any = loadConfig()

local LOG_KEEP = 200
local function note(e: any)
	e.t = tern.now()
	local f = STATE .. "/log.json"
	local ok, prev = pcall(function()
		return if tern.fs.exists(f) then tern.json.decode(tern.fs.read(f, 1048576)) else {}
	end)
	if not ok or type(prev) ~= "table" then
		prev = {}
	end
	table.insert(prev, e)
	while #prev > LOG_KEEP do
		table.remove(prev, 1)
	end
	pcall(function()
		tern.fs.write(f, tern.json.encode(prev))
	end)
end

-- marks.json / classify.json: the board is their only writer; the collector reads them each tick.
local function readState(name: string): { [string]: any }
	local ok, v = pcall(function() return tern.json.decode(tern.fs.read(STATE .. "/" .. name, 1048576)) end)
	return if ok and type(v) == "table" then v else {}
end
local function writeState(name: string, value: any)
	pcall(function() tern.fs.write(STATE .. "/" .. name, tern.json.encode(value)) end)
end

-- Home shown as ~ in paths.
local function tilde(path: string?): string
	local p = path or ""
	if HOME ~= "" and string.sub(p, 1, #HOME) == HOME then
		return "~" .. string.sub(p, #HOME + 1)
	end
	return p
end
-- Where child processes find bun and omp (./setup needs both: it runs bun, and the wizard calls omp): their folders first.
local function childEnv(): { [string]: string }
	local tools = {}
	if config then
		table.insert(tools, config.bun)
		table.insert(tools, config.omp)
	end
	return { PATH = paths.childPath(tools, tern.getenv("PATH") or "/usr/bin:/bin:/usr/sbin:/sbin") }
end

local function el(tag: string, class: string, text: string?, children: { any }?, act: string?): any
	local p: any = { class = class }
	if text then p.text = text end
	if act then p.actions = { click = act } end
	return tern.ui.el(tag, p, children)
end
local function span(class: string, text: string, act: string?): any return el("span", class, text, nil, act) end
-- children lists must have no nil holes: push skips nil, append splices a list.
local function push(t: { any }, v: any) if v ~= nil then table.insert(t, v) end end
local function append(t: { any }, items: { any }) for _, v in items do table.insert(t, v) end end

local function ago(ms: number?): string
	if not ms then return "" end
	local m = math.floor(ms / 60000)
	if m < 1 then return "<1m" end
	if m < 60 then return m .. "m" end
	local h, r = math.floor(m / 60), m % 60
	if h >= 24 then
		local d, hr = math.floor(h / 24), h % 24
		return if hr == 0 then d .. "d" else d .. "d " .. hr .. "h"
	end
	if h >= 10 or r == 0 then return h .. "h" end
	return string.format("%dh%02d", h, r)
end
local function ageClassOf(ms: number): string
	return if ms > 3 * DAY then "aged-3d" elseif ms > DAY then "aged-1d" elseif ms > HOUR then "aged-1h" else ""
end
local function oneLine(s: string?, n: number): string
	local t = string.gsub(s or "", "%s+", " ")
	return if #t > n then string.sub(t, 1, n - 1) .. "…" else t
end
local function nowMs(): number return if os and os.time then os.time() * 1000 else 0 end
local function clock(): string return if os and os.date then os.date("%H:%M:%S") :: string else "" end
local pct = limits.pct

-- ── roles, badges, models ────────────────────────────────────────
local function splitKey(key: string?): (string?, string?, string?) return string.match(key or "", "([^/]+)/([^/]+)/([^/]+)") end
local projOfDir: { [string]: string } = {} -- checkout folder -> project id, rebuilt each render from the registry
local function roleOf(a: any, info: any): (string?, string)
	if info and info.roleKey then
		local _, proj, role = splitKey(info.roleKey)
		return role, proj :: string
	end
	local dir = string.match(a.cwd or "", "([^/]+)$") or "?"
	return nil, projOfDir[dir] or dir
end
local function projectRole(a: any, info: any): string
	local role, proj = roleOf(a, info)
	return if role then proj .. " · " .. role else proj
end
-- A hexagon glyph coloured per role (dev amber, support mint, ops green, reviewer cream): Tern's CSS has no clip-path.
local function hex(role: string?): any return el("i", "awb-hex " .. (role or "none"), "⬢") end
local function badgeOf(role: string?, label: string): any
	return el("span", "awb-badge " .. (role or "none"), nil, { hex(role), span("t", string.upper(label)) })
end
local function badge(a: any, info: any): any
	local role, proj = roleOf(a, info)
	return badgeOf(role, role or proj)
end
local function family(model: string?): string
	local m = string.lower(model or "")
	for _, f in { "opus", "sonnet", "haiku", "kimi", "fable", "codex", "gpt" } do
		if string.find(m, f, 1, true) then return if f == "codex" then "gpt" else f end
	end
	return "other"
end
local function modelChip(model: string?): any
	local m = model or "?"
	return span("awb-model fam-" .. family(m), string.match(m, "([^/]+)$") or m)
end
local function rankOf(a: any): string
	return if a.state == "waiting_input" or a.alert then "needs" elseif a.state == "working" or a.busy then "working" else "idle"
end
local function stateText(a: any, rk: string): string
	return if rk == "needs" then "needs you" elseif rk == "working" then "working" else (a.state or "idle")
end
local function pill(cls: string, text: string): any return span("awb-pill " .. cls, text) end
local function subState(s: any): string return if s.running then "running" elseif s.failed then "failed" else "done" end
local function subMark(st: string): string return if st == "running" then "●" elseif st == "failed" then "✗" else "✓" end
local function subAge(s: any): string return ago(nowMs() - (if s.running then s.started else s.updated)) end
local function delegState(d: any): string
	return if d.status == "completed" then "done" elseif d.status == "claimed" or d.status == "requested" then "waiting" else d.status
end
local function groupHead(class: string, label: string, n: number): any
	return el("div", "awb-group " .. class, nil, { span("awb-glabel", label .. " · " .. n), el("div", "awb-gline", nil) })
end

-- ── provider limits (bar = used, solid line = skip threshold, dotted line = even pace) ──
local function limitRows(): ({ any }, number, number, { any })
	local out, usable, total, alerts = {}, 0, 0, {}
	local short = pending.short or (col and col.routing.short) or 95
	local week = pending.week or (col and col.routing.week) or 80
	for _, rep in (if usage then usage.reports else {}) or {} do
		total += 1
		local ok = true
		-- One meter per window length (5h, 7d, …), whatever label the provider uses; duplicates keep the highest use.
		local byWin: { [string]: any } = {}
		for _, l in rep.limits or {} do
			local dur = limits.windowMs(l.window, l.label)
			local label = limits.meterLabel(dur, l.label)
			local used = pct(((l.amount and l.amount.usedFraction) or 0) * 100)
			local prev = byWin[label]
			if not prev or used > prev.pct then
				byWin[label] = { label = label, pct = used, dur = dur, reset = l.window and l.window.resetsAt }
			end
		end
		local wins = {}
		for _, w in byWin do table.insert(wins, w) end
		table.sort(wins, function(x, y) if x.dur ~= y.dur then return x.dur < y.dur end return x.label < y.label end)
		local meters = {}
		for _, w in wins do
			local cut = if w.dur > 0 and w.dur < DAY then short else week
			local state = if w.pct >= cut then "skip" elseif w.pct >= cut - 10 then "near" else "ok"
			if state == "skip" then ok = false end
			local where = rep.provider .. " " .. w.label
			if state == "skip" then
				push(alerts, { cls = "red", kind = "PROVIDER SKIPPED", text = where .. " at " .. w.pct .. "% · skip threshold " .. cut .. "%" })
			elseif state == "near" then
				push(alerts, { cls = "amber", kind = "PROVIDER NEAR LIMIT", text = where .. " at " .. w.pct .. "% · skips at " .. cut .. "%" })
			end
			-- where even use would be now: elapsed share of the window
			local pace = limits.pace(w.reset, w.dur, nowMs())
			local track = { el("div", "awb-fill " .. state .. " w" .. w.pct, nil), el("div", "awb-cut l" .. cut) }
			if pace then push(track, el("div", "awb-pace l" .. pace)) end
			table.insert(meters, el("div", "awb-meter", nil, {
				span("awb-mlabel", w.label),
				el("div", "awb-track", nil, track),
				span("awb-mpct", w.pct .. "%"),
			}))
			local line = {}
			if w.reset then push(line, span("k", "resets in " .. ago(w.reset - nowMs()))) end
			if pace then
				local diff = w.pct - pace
				push(line, span(if diff <= 0 then "g" else "a", (if #line > 0 then " · " else "") .. math.abs(diff) .. " pts " .. (if diff <= 0 then "under" else "over") .. " pace"))
			end
			if #line > 0 then table.insert(meters, el("div", "awb-reset", nil, line)) end
		end
		if ok then usable += 1 end
		table.insert(out, el("div", "awb-prov", nil, {
			el("div", "awb-provhead", nil, { span("awb-provname", rep.provider), span(if ok then "awb-usable" else "awb-skipped", if ok then "usable" else "skipped") }),
			table.unpack(meters),
		}))
	end
	return out, usable, total, alerts
end

-- ── grouping shared by the table and the cards ───────────────────
type Group = { cls: string, label: string, agents: { any }, notrun: { any }, hidden: number }

local function buildGroups(agents: { any }, notRunning: { any }): { Group }
	local groups: { Group } = {}
	local order = { needs = 1, working = 2, idle = 3 }
	local function sortAgents(list: { any })
		table.sort(list, function(x, y)
			local rx, ry = order[rankOf(x)], order[rankOf(y)]
			if rx ~= ry then return rx < ry end
			return (x.title or "") < (y.title or "")
		end)
	end
	if groupBy == "project" then
		local byName: { [string]: any } = {}
		local function bucket(name: string)
			byName[name] = byName[name] or { agents = {}, notrun = {}, needs = 0, working = 0 }
			return byName[name]
		end
		for _, a in agents do
			local _, proj = roleOf(a, col and col.panes[tostring(a.pane)])
			local g = bucket(proj)
			table.insert(g.agents, a)
			local rk = rankOf(a)
			if rk == "needs" then g.needs += 1 elseif rk == "working" then g.working += 1 end
		end
		for _, r in notRunning do
			local _, proj = splitKey(r.key)
			table.insert(bucket(proj :: string).notrun, r)
		end
		local names = {}
		for n in byName do table.insert(names, n) end
		table.sort(names, function(x, y)
			local gx, gy = byName[x], byName[y]
			local sx = if gx.needs > 0 then 0 elseif gx.working > 0 then 1 else 2
			local sy = if gy.needs > 0 then 0 elseif gy.working > 0 then 1 else 2
			if sx ~= sy then return sx < sy end
			return x < y
		end)
		for _, n in names do
			local g = byName[n]
			sortAgents(g.agents)
			local cls = if g.needs > 0 then "needs" elseif g.working > 0 then "working" else "idle"
			local label = string.upper(n) .. (if g.needs > 0 then " · " .. g.needs .. " needs you" else "") .. (if g.working > 0 then " · " .. g.working .. " working" else "")
			table.insert(groups, { cls = cls, label = label, agents = g.agents, notrun = g.notrun, hidden = 0 })
		end
	else
		local needs, working, idle = {}, {}, {}
		for _, a in agents do
			local rk = rankOf(a)
			table.insert(if rk == "needs" then needs elseif rk == "working" then working else idle, a)
		end
		sortAgents(needs); sortAgents(working); sortAgents(idle)
		table.insert(groups, { cls = "needs", label = "NEEDS YOU", agents = needs, notrun = {}, hidden = 0 })
		table.insert(groups, { cls = "working", label = "WORKING", agents = working, notrun = {}, hidden = 0 })
		local shownIdle, shownNot, hidden = {}, {}, 0
		for i, a in idle do
			if showAllIdle or i <= 6 then table.insert(shownIdle, a) else hidden += 1 end
		end
		for i, r in notRunning do
			if showAllIdle or i <= 5 then table.insert(shownNot, r) else hidden += 1 end
		end
		table.insert(groups, { cls = "idle", label = "IDLE", agents = shownIdle, notrun = shownNot, hidden = hidden })
	end
	return groups
end
local function moreLine(g: Group): any?
	if g.hidden > 0 then return el("div", "awb-more", "+ " .. g.hidden .. " more", nil, "more") end
	if groupBy == "state" and g.cls == "idle" and showAllIdle then return el("div", "awb-more", "− show less", nil, "more") end
	return nil
end
-- subagents and delegations of one agent, as {sub=} / {deleg=} items in that order
local function childItems(info: any, delegs: { any }): { any }
	local items = {}
	for _, s in (info and info.subs) or {} do table.insert(items, { sub = s }) end
	for _, d in delegs do table.insert(items, { deleg = d }) end
	return items
end

-- ── table view ───────────────────────────────────────────────────
local COLS = { "AGENT", "PROJECT · ROLE", "STATE", "TIME", "SUBS", "LAST", "TAB" }

local function row(kind: string, cells: { any }, act: string?): any
	return el("div", "awb-row " .. kind, nil, cells, act)
end

local function agentRows(a: any, group: string, info: any, delegs: { any }): { any }
	local pane = tostring(a.pane)
	local role = roleOf(a, info)
	local subs = if info then info.subs else {}
	local dup = info and col and col.dupes[info.session]
	local tabText = if a.parked then "parked" elseif info then "tab " .. info.tab else ""
	local isSel = selected == pane
	local agentCell = { hex(role), span("awb-mark " .. group, if group == "needs" then "◆" elseif group == "working" then "●" else "○"), span("awb-title", oneLine(a.title, 44)) }
	if dup then push(agentCell, span("awb-dup", "⚠ ×" .. dup)) end
	local out = {
		row((if isSel then "sel " else "") .. group, {
			el("span", "awb-c awb-agent", nil, agentCell),
			span("awb-c awb-proj", projectRole(a, info)),
			span("awb-c awb-state " .. group, stateText(a, group)),
			span("awb-c awb-time", ago(info and info.activity and (nowMs() - info.activity))),
			span("awb-c awb-subs", tostring(#subs + #delegs)),
			span("awb-c awb-last", oneLine(a.last_message, 80)),
			if isSel then span("awb-c awb-tab go", "⏎ focus", "focus=" .. pane) else span("awb-c awb-tab", tabText),
		}, "sel=" .. pane),
	}
	if dup then
		table.insert(out, el("div", "awb-warnline", "⚠ session " .. string.sub(info.session, 1, 8) .. " open in " .. dup .. " panes — close one"))
	end
	local items = childItems(info, delegs)
	for i, it in items do
		local branch = if i == #items then "└ " else "├ "
		if it.sub then
			local s = it.sub
			local st = subState(s)
			table.insert(out, row("sub", {
				el("span", "awb-c awb-agent", nil, { span("awb-branch", branch), span("awb-mark " .. st, subMark(st)), span("awb-subname", s.name), span("awb-subtype", s.agent or "") }),
				el("span", "awb-c", nil, { modelChip(s.model) }),
				span("awb-c awb-state " .. st, st),
				span("awb-c awb-time", subAge(s)),
				span("awb-c", ""),
				span("awb-c awb-last dim", oneLine(s.last, 80)),
				span("awb-c", ""),
			}))
		else
			local d = it.deleg
			local st = delegState(d)
			table.insert(out, row("sub", {
				el("span", "awb-c awb-agent", nil, { span("awb-branch", branch), span("awb-mark deleg", "⇄"), span("awb-subname", d.agentKey .. " · " .. oneLine(d.objective, 28)) }),
				span("awb-c", ""),
				span("awb-c awb-state " .. st, st),
				span("awb-c awb-time", ago(nowMs() - d.created)),
				span("awb-c", ""),
				span("awb-c awb-last dim", "delegation " .. d.id),
				span("awb-c", ""),
			}))
		end
	end
	return out
end

local function notRunRow(r: any): any
	local _, proj, role = splitKey(r.key)
	return row("notrun", {
		el("span", "awb-c awb-agent", nil, { hex(role), span("awb-mark notrun", "◌"), span("awb-title dim", proj .. " · " .. role) }),
		span("awb-c awb-proj dim", "not running"),
		span("awb-c", ""), span("awb-c", ""), span("awb-c", ""), span("awb-c", ""),
		span("awb-c awb-tab go", "⏎ start", "start=" .. r.key),
	})
end

local function tableBody(groups: { Group }, delegsByPane: { [string]: { any } }): { any }
	local headCells = {}
	for _, h in COLS do table.insert(headCells, span("awb-c", h)) end
	local body = { el("div", "awb-row awb-colhead", nil, headCells) }
	for _, g in groups do
		table.insert(body, groupHead(g.cls, g.label, #g.agents + #g.notrun + g.hidden))
		for _, a in g.agents do
			local k = tostring(a.pane)
			append(body, agentRows(a, rankOf(a), col and col.panes[k], delegsByPane[k] or {}))
		end
		for _, r in g.notrun do table.insert(body, notRunRow(r)) end
		push(body, moreLine(g))
	end
	return body
end

-- ── cards view ───────────────────────────────────────────────────
local function card(a: any, info: any, delegs: { any }): any
	local pane = tostring(a.pane)
	local rk = rankOf(a)
	local isSel = selected == pane
	local dup = info and col and col.dupes[info.session]
	local head = { badge(a, info), pill(rk, stateText(a, rk)) }
	if dup then push(head, span("awb-dup", "⚠ ×" .. dup)) end
	if isSel then push(head, span("awb-cfocus go", "⏎ focus", "focus=" .. pane)) end
	local kids = {
		el("div", "awb-chead", nil, head),
		span("awb-ctitle", oneLine(a.title, 70)),
		el("div", "awb-cmeta", nil, { modelChip(a.model), span("k", tilde(a.cwd)) }),
		el("div", "awb-msg" .. (if rk == "needs" then " q" else ""), if (a.last_message or "") == "" then "no message yet" else oneLine(a.last_message, 180)),
	}
	local items = childItems(info, delegs)
	if #items > 0 then
		local lines = {}
		for _, it in items do
			if it.sub then
				local st = subState(it.sub)
				table.insert(lines, el("div", "awb-csub", nil, { span("awb-mark " .. st, subMark(st)), span("v", it.sub.name), span("awb-subtype", it.sub.agent or ""), modelChip(it.sub.model), span("k", subAge(it.sub)) }))
			else
				local d = it.deleg
				table.insert(lines, el("div", "awb-csub", nil, { span("awb-mark deleg", "⇄"), span("v", d.agentKey), span("k", oneLine(d.objective, 40)), span("awb-state " .. delegState(d), delegState(d)), span("k", ago(nowMs() - d.created)) }))
			end
		end
		push(kids, el("div", "awb-csubs", nil, lines))
	end
	local foot = (if info then string.sub(info.session, 1, 8) else "?") .. " · " .. (if a.parked then "parked" elseif info then "tab " .. info.tab else "pane " .. pane) .. " · " .. (if info and info.activity then ago(nowMs() - info.activity) .. " ago" else "")
	push(kids, span("awb-cfoot", foot))
	return el("div", "awb-card " .. rk .. (if isSel then " sel" else ""), nil, kids, "sel=" .. pane)
end
local function notRunCard(r: any): any
	local _, proj, role = splitKey(r.key)
	return el("div", "awb-card notrun", nil, {
		el("div", "awb-chead", nil, { badgeOf(role, role :: string), pill("notrun", "not running"), span("awb-cfocus go", "⏎ start", "start=" .. r.key) }),
		span("awb-ctitle dim", proj .. " · " .. role),
		el("div", "awb-cmeta", nil, { modelChip("@" .. (if r.tier ~= "" then r.tier else "default")), span("k", oneLine(r.description, 60)) }),
	})
end
local function cardsBody(groups: { Group }, delegsByPane: { [string]: { any } }): { any }
	local body = {}
	for _, g in groups do
		table.insert(body, groupHead(g.cls, g.label, #g.agents + #g.notrun + g.hidden))
		local cards = {}
		for _, a in g.agents do
			local k = tostring(a.pane)
			table.insert(cards, card(a, col and col.panes[k], delegsByPane[k] or {}))
		end
		for _, r in g.notrun do table.insert(cards, notRunCard(r)) end
		if #cards > 0 then table.insert(body, el("div", "awb-cards", nil, cards)) end
		push(body, moreLine(g))
	end
	return body
end

-- ── selected panel: STATUS | ACTIVITY | SUBAGENTS ────────────────
local function detailPanel(sel: any, info: any, delegs: { any }): any
	if not sel then
		return el("div", "awb-detail", nil, { el("div", "awb-dsec", nil, { span("awb-dhead", "SELECTED"), span("k", "click a row or card to see its details") }) })
	end
	local rk = rankOf(sel)
	local pane = tostring(sel.pane)
	local status = {
		span("awb-dhead", "STATUS"),
		el("div", "awb-dl", nil, { pill(rk, stateText(sel, rk)), span("k", " "), modelChip(sel.model), span("k", " "), badge(sel, info) }),
		el("div", "awb-dl", nil, { span("k", "session "), span("v", if info then string.sub(info.session, 1, 8) else "?"), span("k", "  pane "), span("v", pane), span("k", "  "), span("v", if sel.parked then "parked" elseif info then "tab " .. info.tab else "") }),
		el("div", "awb-dl", nil, { span("k", "cwd "), span("v", tilde(sel.cwd)) }),
		el("div", "awb-dl", nil, { span("awb-btn", "⏎ focus pane", "focus=" .. pane) }),
	}
	local activity = {
		span("awb-dhead", "ACTIVITY"),
		el("div", "awb-msg" .. (if rk == "needs" then " q" else ""), if (sel.last_message or "") == "" then "no message yet" else (if rk == "needs" then "asks: " else "") .. oneLine(sel.last_message, 300)),
		el("div", "awb-dl", nil, { span("k", "last activity "), span("v", if info and info.activity then ago(nowMs() - info.activity) .. " ago" else "?") }),
	}
	local items = childItems(info, delegs)
	local subs = { span("awb-dhead", "SUBAGENTS · " .. #items) }
	if #items == 0 then push(subs, span("k", "none")) end
	for _, it in items do
		if it.sub then
			local st = subState(it.sub)
			push(subs, el("div", "awb-dl", nil, { span("awb-mark " .. st, subMark(st) .. " "), span("v", it.sub.name), span("awb-subtype", it.sub.agent or ""), modelChip(it.sub.model), span("k", " " .. subAge(it.sub)) }))
		else
			local d = it.deleg
			push(subs, el("div", "awb-dl", nil, { span("awb-mark deleg", "⇄ "), span("v", d.agentKey), span("k", " " .. oneLine(d.objective, 40) .. " "), span("awb-state " .. delegState(d), delegState(d)), span("k", " " .. ago(nowMs() - d.created)) }))
		end
	end
	return el("div", "awb-detail", nil, {
		el("div", "awb-dsec", nil, status), el("div", "awb-dsec", nil, activity), el("div", "awb-dsec", nil, subs),
		span("awb-dclose", "✕ close", "deselect"),
	})
end

-- ── roles & types view ───────────────────────────────────────────
local ROLE_ORDER = { dev = 1, support = 2, ops = 3, reviewer = 4 }
local function tile(cls: string, n: string, label: string): any
	return el("div", "awb-tile " .. cls, nil, { span("n", n), span("l", label) })
end

local function timeline(agents: { any }): { any }
	local t0 = nowMs() - WINDOW
	local lanes = {}
	for _, a in agents do
		local info = col and col.panes[tostring(a.pane)]
		local bars = {}
		for _, s in (info and info.subs) or {} do
			local s1 = if s.running then nowMs() else s.updated
			if s1 >= t0 then
				local s0 = math.max(s.started, t0)
				local left = pct((s0 - t0) / WINDOW * 100)
				local width = math.max(1, math.min(100 - left, pct((s1 - s0) / WINDOW * 100)))
				table.insert(bars, el("div", "awb-bar " .. subState(s) .. " l" .. left .. " w" .. width, nil, nil))
			end
		end
		if #bars > 0 then
			for _, l in { 50, 75 } do table.insert(bars, el("div", "awb-tl l" .. l)) end
			table.insert(lanes, el("div", "awb-lane", nil, { span("awb-lanelabel", oneLine(a.title, 28)), el("div", "awb-lanebar", nil, bars) }, "sel=" .. tostring(a.pane)))
		end
	end
	local body = { groupHead("idle", "LAST 2 HOURS · SUBAGENTS", #lanes) }
	table.insert(body, el("div", "awb-lane", nil, { span("awb-lanelabel", ""), el("div", "awb-laneticks", nil, {
		span("awb-tick l0", "2h"), span("awb-tick l50", "1h"), span("awb-tick l75", "30m"), span("awb-tick end l100", "now"),
	}) }))
	if #lanes == 0 then table.insert(body, span("awb-rsub pad", "no subagent ran in the last 2 hours")) end
	append(body, lanes)
	return body
end

local function rolesBody(agents: { any }): { any }
	local reg = (col and col.registry) or {}
	local paneOfRole, agentOfPane = {}, {}
	local liveRoles = 0
	for p, info in (col and col.panes) or {} do
		if info.roleKey then paneOfRole[info.roleKey] = p; liveRoles += 1 end
	end
	for _, a in agents do agentOfPane[tostring(a.pane)] = a end
	local roles, projects, byRole = {}, {}, {}
	local seenR, seenP = {}, {}
	for _, r in reg do
		local org, proj, role = splitKey(r.key)
		if not seenR[role] then seenR[role] = true; table.insert(roles, role) end
		if not seenP[proj] then seenP[proj] = true; table.insert(projects, proj) end
		byRole[role] = byRole[role] or { def = r, projects = {} }
		table.insert(byRole[role].projects, { proj = proj, key = r.key })
	end
	table.sort(roles, function(x, y) return (ROLE_ORDER[x] or 9) < (ROLE_ORDER[y] or 9) or ((ROLE_ORDER[x] or 9) == (ROLE_ORDER[y] or 9) and x < y) end)
	local types = (col and col.agentTypes) or {}
	local runs, used = 0, 0
	for _, t in types do runs += t.runs; if t.runs > 0 then used += 1 end end

	local body = {
		el("div", "awb-tiles inner", nil, {
			tile("v", tostring(#roles), "roles"),
			tile("v", tostring(#projects), "projects staffed"),
			tile("working", tostring(liveRoles), "workspace agents running"),
			tile("v", tostring(runs), "subagent runs · 7d"),
			tile("v", used .. " / " .. #types, "types used / defined"),
		}),
		groupHead("working", "ROLES", #roles),
		el("div", "awb-row awb-colhead rl", nil, { span("awb-c", "ROLE"), span("awb-c", "WRITES"), span("awb-c", "MODEL"), span("awb-c", "STAFFED IN") }),
	}
	for _, role in roles do
		local d = byRole[role].def
		local chips = {}
		for _, p in byRole[role].projects do
			local pane = paneOfRole[p.key]
			local a = pane and agentOfPane[pane]
			if a then
				local rk = rankOf(a)
				table.insert(chips, span("awb-chip " .. rk, (if rk == "needs" then "◆ " elseif rk == "working" then "● " else "○ ") .. p.proj, "focus=" .. pane))
			else
				table.insert(chips, span("awb-chip start", "◌ " .. p.proj, "start=" .. p.key))
			end
		end
		table.insert(body, el("div", "awb-row rl", nil, {
			el("span", "awb-c", nil, { badgeOf(role, role) }),
			span("awb-c " .. (if d.writes then "a" else "g"), if d.writes then "writes files" else "read-only"),
			el("span", "awb-c", nil, { modelChip("@" .. (if d.tier ~= "" then d.tier else "default")) }),
			el("span", "awb-c awb-chips", nil, chips),
		}))
		local rule = oneLine(d.description, 120)
		if d.mustNot and #d.mustNot > 0 then rule = rule .. (if rule ~= "" then "  ·  " else "") .. "must not: " .. table.concat(d.mustNot, " · ") end
		table.insert(body, el("div", "awb-rule2", rule))
	end

	table.insert(body, groupHead("idle", "SUBAGENT TYPES · LAST 7 DAYS", #types))
	table.insert(body, el("div", "awb-row awb-colhead ty", nil, {
		span("awb-c", "TYPE"), span("awb-c", "SOURCE"), span("awb-c", "MODEL"), span("awb-c", "RUNS 7D"), span("awb-c", "NOW"), span("awb-c", "USED IN"),
	}))
	for _, t in types do
		table.insert(body, el("div", "awb-row ty" .. (if t.runs == 0 then " unused" else ""), nil, {
			el("span", "awb-c awb-agent", nil, { span("awb-mark " .. (if t.running > 0 then "running" else "idle"), if t.running > 0 then "●" elseif t.runs > 0 then "○" else "·"), span("awb-title", t.name) }),
			span("awb-c dim", t.source),
			-- a definition often names a model role (task, slow); show the model that actually ran when one did
			el("span", "awb-c", nil, { modelChip(if family(t.model) == "other" and t.models[1] then t.models[1] else t.model) }),
			span("awb-c", tostring(t.runs)),
			span("awb-c " .. (if t.running > 0 then "g" else "dim"), if t.running > 0 then t.running .. " running" else "—"),
			span("awb-c dim", table.concat(t.projects, ", ")),
		}, "type=" .. t.name))
	end
	append(body, timeline(agents))
	return body
end

-- ── alert strips ─────────────────────────────────────────────────
local function strips(alerts: { any }): any?
	if #alerts == 0 then return nil end
	local out = {}
	for i, al in alerts do
		if i <= 3 then
			table.insert(out, el("div", "awb-strip " .. al.cls, nil, { span("awb-skind", al.kind), span("awb-stext", al.text) }, al.act))
		end
	end
	if #alerts > 3 then table.insert(out, el("div", "awb-strip more", "+" .. (#alerts - 3) .. " more")) end
	return el("div", "awb-strips", nil, out)
end

-- ── sessions view ────────────────────────────────────────────────
local GROUP_LABEL = { needs = "NEEDS YOU NOW", waiting = "WAITING ON YOU", ["agent-done"] = "AGENT SAYS DONE", working = "WORKING", ["in-progress"] = "IN PROGRESS", none = "NO SUMMARY", done = "DONE" }
local function sessionsBody(agents: { any }): { any }
	local byPane = {}
	for _, a in agents do byPane[a.pane] = a end
	local rows = (col and col.sessions) or {}
	local statusOf = function(r) return sessions.status(r, r.pane and byPane[r.pane]) end
	sessions.sort(rows, statusOf)
	local count: { [string]: number } = {}
	for _, r in rows do
		local s = statusOf(r)
		count[s] = (count[s] or 0) + 1
	end
	local cls = function(s: string): string
		return if s == "needs" or s == "waiting" then "needs" elseif s == "done" or s == "none" then "idle" else "working"
	end
	local out, last = {}, nil
	for _, r in rows do
		local st = statusOf(r)
		if st ~= "done" or showDone then
			if st ~= last then
				table.insert(out, groupHead(cls(st), GROUP_LABEL[st] or st, count[st]))
				last = st
			end
			local age = nowMs() - r.active
			local pillText = (if r.base.source == "suggested" and st == r.base.status then "suggested · " else "") .. string.lower(GROUP_LABEL[st] or st)
			local acts = { span("awb-c awb-tab go", if r.pane then "⏎ focus" else "⏎ resume", "jump=" .. r.id) }
			push(acts, if st == "done" then span("awb-c go", "↺ reopen", "reopen=" .. r.id) else span("awb-c go", "✓ done", "done=" .. r.id))
			if r.recap ~= "" and st ~= "done" then
				push(acts, span("awb-c go", if classifying[r.id] then "… classifying" elseif classifyErr[r.id] then "? classify failed" else "? classify", "classify=" .. r.id))
			end
			table.insert(out, el("div", "awb-srow " .. ageClassOf(age), nil, {
				span("awb-c", r.project .. (if r.role then " · " .. r.role else "")),
				span("awb-c awb-stitle", oneLine(r.title, 60)),
				pill(cls(st), pillText),
				span("awb-c k", ago(age)),
				span("awb-c awb-snext", oneLine(r.next, 120)),
				el("div", "awb-sacts", nil, acts),
			}))
		end
	end
	local doneN = count.done or 0
	if doneN > 0 then table.insert(out, el("div", "awb-more", if showDone then "− hide done" else "+ " .. doneN .. " done", nil, "showdone")) end
	if #out == 0 then table.insert(out, el("div", "awb-notice", "No workspace sessions in the last " .. sessDays .. " days.", nil)) end
	return out
end

local function view(cx: any): any
	if not config then
		return el("div", "awb", nil, { el("div", "awb-notice", "The agents board is not set up on this machine: run ./setup dashboard on in the workspace folder, then reload Tern's plugins.", nil) })
	end
	local agents = cx.agents:list()
	projOfDir = {}
	for _, r in (col and col.registry) or {} do
		local _, proj = splitKey(r.key)
		local dir = string.match(r.cwd or "", "([^/]+)$")
		if dir then projOfDir[dir] = proj :: string end
	end
	local needs, working, idle = {}, {}, {}
	local liveRoles = {}
	for _, a in agents do
		local info = col and col.panes[tostring(a.pane)]
		if info and info.roleKey then liveRoles[info.roleKey] = true end
		local rk = rankOf(a)
		table.insert(if rk == "needs" then needs elseif rk == "working" then working else idle, a)
	end
	local notRunning = {}
	for _, r in (col and col.registry) or {} do
		if not liveRoles[r.key] then table.insert(notRunning, r) end
	end
	table.sort(notRunning, function(x, y) return x.key < y.key end)

	local delegsByPane: { [string]: { any } } = {}
	for _, d in (col and col.delegations) or {} do
		local k = tostring(d.parentPane)
		delegsByPane[k] = delegsByPane[k] or {}
		table.insert(delegsByPane[k], d)
	end
	local subsRunning, longRuns = 0, {}
	local titleOfPane = {}
	for _, a in agents do titleOfPane[tostring(a.pane)] = a.title or "" end
	for p, info in (col and col.panes) or {} do
		for _, s in info.subs do
			if s.running then
				subsRunning += 1
				if nowMs() - s.started > LONG_RUN then table.insert(longRuns, { pane = p, sub = s }) end
			end
		end
	end

	-- alerts: waiting for you, running long, same session, providers
	local provs, usable, total, provAlerts = limitRows()
	local alerts = {}
	table.sort(needs, function(x, y) return (x.title or "") < (y.title or "") end)
	for _, a in needs do
		push(alerts, { cls = "amber", kind = "WAITING FOR YOU", text = oneLine(a.title, 40) .. " — " .. oneLine(a.last_message, 140), act = "sel=" .. tostring(a.pane) })
	end
	for _, l in longRuns do
		push(alerts, { cls = "amber", kind = "RUNNING LONG", text = l.sub.name .. " (" .. (l.sub.agent or "task") .. ") under " .. oneLine(titleOfPane[l.pane], 40) .. " · " .. ago(nowMs() - l.sub.started), act = "sel=" .. l.pane })
	end
	for sid, n in (col and col.dupes) or {} do
		push(alerts, { cls = "red", kind = "SAME SESSION", text = "session " .. string.sub(sid, 1, 8) .. " open in " .. n .. " panes — close one" })
	end
	append(alerts, provAlerts)

	-- every view is built on each render so a broken path shows up in the log even when not displayed
	local groups = buildGroups(agents, notRunning)
	local bodies = { table = tableBody(groups, delegsByPane), cards = cardsBody(groups, delegsByPane), roles = rolesBody(agents), sessions = sessionsBody(agents) }
	local body = bodies[viewMode]

	local sel = nil
	for _, a in agents do if tostring(a.pane) == selected then sel = a end end
	local detail = detailPanel(sel, sel and col and col.panes[selected :: string], (selected and delegsByPane[selected :: string]) or {})

	-- right rail
	local r = (col and col.routing) or { on = false, short = 95, week = 80, roles = {} }
	local short, week = pending.short or r.short, pending.week or r.week
	local dirty = (short ~= r.short) or (week ~= r.week)
	local roles = {}
	for role, models in r.roles do table.insert(roles, el("div", "awb-dl", nil, { span("v", role .. " "), span("k", table.concat(models, " → ")) })) end
	if #roles == 0 then
		table.insert(roles, el("div", "awb-dl", nil, { span("v", "task "), span("k", "not set · omp default") }))
		table.insert(roles, el("div", "awb-dl", nil, { span("v", "slow "), span("k", "not set · omp default") }))
	end
	-- The judge is an omp model role (find ranking, judged rules), not routed; shown here beside the routed roles.
	table.insert(roles, span("awb-rsub", "judge model (omp role, not routed)"))
	table.insert(roles, el("div", "awb-dl", nil, { span("v", "judge "), span("k", r.judge or "not set · omp default") }))
	local today = (col and col.today) or {}
	local rail = el("div", "awb-rail", nil, {
		el("div", "awb-rhead", nil, { span("awb-rtitle", "PROVIDER LIMITS"), span("awb-rmeta", "↻ 60s") }),
		span("awb-rsub", "bar = used · solid line = skip threshold · dotted = even pace"),
		if usage then el("div", "awb-provs", nil, provs) else span("awb-rsub", "loading omp usage…"),
		el("div", "awb-legend", nil, { span("k", "colours: "), span("ok", "■ ok "), span("near", "■ within 10 pts "), span("skip", "■ skipped") }),
		el("div", "awb-rule", nil),
		el("div", "awb-rhead", nil, { span("awb-rtitle", "ROUTING"), span("awb-toggle" .. (if r.on then " on" else ""), if r.on then "[ on ]" else "[ off ]") }),
		span("awb-rsub", "skip at"),
		el("div", "awb-step", nil, { span("k", "short (<1d)"), el("div", "awb-stepper", nil, { span("b", "−", "short=-5"), span("v", short .. " %"), span("b", "+", "short=5") }) }),
		el("div", "awb-step", nil, { span("k", "week (≥1d)"), el("div", "awb-stepper", nil, { span("b", "−", "week=-5"), span("v", week .. " %"), span("b", "+", "week=5") }) }),
		span("awb-rsub", "roles"),
		table.unpack(roles),
	})
	local saveRow
	if r.on and dirty and confirmSave then
		saveRow = el("div", "awb-saverow", nil, {
			span("awb-save", "CONFIRM", "saveok"), span("awb-save off", "cancel", "savecancel"),
			span("awb-rsub", "runs ./setup routing limits " .. short .. " " .. week .. " and regenerates every project agent"),
		})
	else
		local hint = if saveMsg then saveMsg
			elseif not r.on then "routing is off: turn it on with ./setup routing set first"
			elseif dirty then "will ask before running ./setup routing limits " .. short .. " " .. week
			else "no changes"
		saveRow = el("div", "awb-saverow", nil, {
			span("awb-save" .. (if r.on and dirty then "" else " off"), "SAVE", if r.on and dirty then "save" else nil),
			span("awb-rsub", hint),
		})
	end
	local rail2 = el("div", "awb-rail2", nil, {
		saveRow,
		el("div", "awb-rule", nil),
		span("awb-rtitle", "TODAY"),
		el("div", "awb-dl", nil, { span("k", "delegations "), span("v", (today.delegationsDone or 0) .. " done · " .. (today.delegationsOpen or 0) .. " open · " .. (today.delegationsStalled or 0) .. " stalled") }),
		el("div", "awb-dl", nil, { span("k", "subagents "), span("v", (today.subsDone or 0) .. " done · " .. (today.subsRunning or 0) .. " running · " .. (today.subsFailed or 0) .. " failed") }),
	})

	local function vtab(id: string, label: string): any
		return span("awb-vtab" .. (if viewMode == id then " on" else ""), label, "view=" .. id)
	end
	local headKids = {
		el("div", "awb-logo", nil, { el("i", "q1"), el("i", "q2"), el("i", "q3"), el("i", "q4", "›") }),
		span("awb-brand", "agent-workspace"), span("awb-brand2", "mission control"),
		el("div", "awb-views", nil, { vtab("table", "TABLE"), vtab("cards", "CARDS"), vtab("roles", "ROLES & TYPES"), vtab("sessions", "SESSIONS") }),
		span("awb-clock", clock()),
	}
	if viewMode == "sessions" then
		push(headKids, span("awb-groupby", "⏭ next waiting", "nextwait"))
		for _, d in { 1, 7, 30 } do push(headKids, span("awb-vtab" .. (if sessDays == d then " on" else ""), d .. "d", "days=" .. d)) end
	elseif viewMode ~= "roles" then
		push(headKids, span("awb-groupby", "group: " .. groupBy .. " ⇅", "group"))
	end
	local tiles = el("div", "awb-tiles", nil, {
		tile("working", tostring(#working), "working now"),
		tile("needs", tostring(#needs), "waiting for you"),
		tile("v", tostring(subsRunning), "subagents running"),
		tile("idle", tostring(#idle + #notRunning), "idle"),
		tile(if usable == total then "working" else "needs", usable .. " / " .. total, "providers usable"),
	})
	local foot = el("div", "awb-foot", nil, {
		span("k", "click row "), span("g", "select"), span("k", " · "), span("g", "⏎ focus"), span("k", " pane / "),
		span("g", "⏎ start"), span("k", " idle agent · "), span("g", "+ more"), span("k", " expand · updates every 5 s"),
		span("awb-footr", ((col and col.ompCount) or "?") .. " omp · " .. #agents .. " live"),
	})
	local main = { el("div", "awb-table", nil, body) }
	-- The panel shows only while an agent is selected; ✕ close (or clicking the row again) gives the list its room back.
	if viewMode ~= "roles" and viewMode ~= "sessions" and sel then push(main, detail) end
	local root = { el("div", "awb-head", nil, headKids), tiles }
	push(root, strips(alerts))
	push(root, el("div", "awb-body", nil, {
		el("div", "awb-main", nil, main),
		el("div", "awb-side", nil, { rail, rail2 }),
	}))
	push(root, foot)
	return el("div", "awb", nil, root)
end

-- ── styles (agent-workspace palette) ─────────────────────────────
local pos = {}
for i = 0, 100 do
	table.insert(pos, string.format(".awb .w%d{width:%d%%}.awb .l%d{left:%d%%}", i, i, i, i))
end
tern.css("board", [[
.awb{--bg:#1c2723;--panel:#253932;--hi:#2f473f;--cream:#f6f6ee;--mint:#7fb3a2;--green:#76e876;--amber:#e5b85c;--red:#ef6b5b;--line:rgba(246,246,238,.12);
 background:var(--bg);color:var(--cream);font:12.5px/1.55 ui-monospace,"SF Mono",Menlo,monospace;position:absolute;inset:0;overflow:hidden;display:flex;flex-direction:column;}
.awb span,.awb div{font-family:inherit}
.awb-head{display:flex;align-items:center;gap:10px;padding:5px 16px;border-bottom:1px solid var(--line);font-size:11.5px}
.awb-groupby{border:1px solid var(--line);padding:0 8px;color:var(--mint);cursor:pointer}
.awb-views{display:flex;border:1px solid var(--line);margin-left:30px}
.awb-vtab{padding:0 10px;color:var(--mint);cursor:pointer;letter-spacing:1px}
.awb-vtab.on{background:var(--hi);color:var(--green)}
.awb-logo{display:grid;grid-template-columns:7px 7px;gap:2px;padding:3px;border-radius:5px;background:linear-gradient(#2f473f,#1c2723);border:1px solid var(--line)}
.awb-logo i{width:7px;height:7px;border-radius:2px;display:block;font-size:0;background:var(--cream)}
.awb-logo .q1{background:var(--cream)}.awb-logo .q2{background:rgba(246,246,238,.55)}.awb-logo .q3{background:rgba(246,246,238,.3)}.awb-logo .q4{background:var(--green)}
.awb-brand{font:700 13px "Inter Tight",Inter,system-ui,sans-serif;color:var(--cream)}
.awb-brand2{font:400 13px "Inter Tight",Inter,system-ui,sans-serif;color:var(--green);margin-left:-5px}
.awb-clock{color:var(--mint);margin-left:auto}
.awb .g{color:var(--green)}.awb .a{color:var(--amber)}.awb .r{color:var(--red)}.awb .k{color:var(--mint)}.awb .v{color:var(--cream)}.awb .amber{color:var(--amber)}
.awb-tiles{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;padding:8px 16px;border-bottom:1px solid var(--line)}
.awb-tiles.inner{border:0;padding:10px 20px 4px}
.awb-tile{background:var(--panel);padding:4px 12px;border-left:3px solid var(--mint)}
.awb-tile .n{display:block;font:700 22px/1.2 "Inter Tight",Inter,system-ui,sans-serif;color:var(--cream)}
.awb-tile .l{color:var(--mint);font-size:10.5px;letter-spacing:1.5px;text-transform:uppercase}
.awb-tile.working{border-color:var(--green)}.awb-tile.working .n{color:var(--green)}
.awb-tile.needs{border-color:var(--amber)}.awb-tile.needs .n{color:var(--amber)}
.awb-tile.idle{border-color:var(--mint)}.awb-tile.idle .n{color:var(--mint)}
.awb-strips{display:flex;flex-direction:column;gap:2px;padding:4px 16px;border-bottom:1px solid var(--line)}
.awb-strip{display:flex;gap:12px;padding:2px 10px;font-size:11.5px;cursor:pointer;border-left:3px solid;white-space:nowrap;overflow:hidden}
.awb-strip.amber{background:rgba(229,184,92,.12);border-color:var(--amber);color:var(--amber)}
.awb-strip.red{background:rgba(239,107,91,.14);border-color:var(--red);color:var(--red)}
.awb-strip.more{border-color:transparent;color:var(--mint);cursor:default}
.awb-skind{letter-spacing:1.5px;font-size:10.5px;min-width:150px}
.awb-stext{color:var(--cream);overflow:hidden;text-overflow:ellipsis}
.awb-hex{display:inline-block;flex:none;font-style:normal;font-size:15px;line-height:1;color:var(--mint);opacity:.45}
.awb-hex.dev{color:var(--amber);opacity:1}.awb-hex.support{color:var(--mint);opacity:1}.awb-hex.ops{color:var(--green);opacity:1}.awb-hex.reviewer{color:var(--cream);opacity:1}
.awb-badge{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;letter-spacing:1.5px;color:var(--mint)}
.awb-badge.dev .t{color:var(--amber)}.awb-badge.support .t{color:var(--mint)}.awb-badge.ops .t{color:var(--green)}.awb-badge.reviewer .t{color:var(--cream)}
.awb-model{font-size:11px;border:1px solid currentColor;border-radius:3px;padding:0 5px;opacity:.9}
.awb .fam-opus{color:#f0a060}.awb .fam-sonnet{color:#8fb8ff}.awb .fam-haiku{color:#76e876}.awb .fam-kimi{color:#7fd6c8}.awb .fam-fable{color:#c49bff}.awb .fam-gpt{color:#e8e2d2}.awb .fam-other{color:var(--mint)}
.awb-pill{font-size:10.5px;letter-spacing:1px;padding:0 7px;border-radius:9px;border:1px solid currentColor}
.awb-pill.needs{color:var(--amber)}.awb-pill.working{color:var(--green)}.awb-pill.idle,.awb-pill.notrun{color:var(--mint)}
.awb-body{display:grid;grid-template-columns:1fr 360px;flex:1;min-height:0;overflow:hidden}
.awb-main{display:flex;flex-direction:column;min-width:0;min-height:0}
.awb-table{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding-bottom:12px}
.awb-colhead{position:sticky;top:0;z-index:1}
.awb-row{display:grid;grid-template-columns:minmax(260px,3fr) minmax(150px,1.6fr) 100px 60px 50px minmax(200px,4fr) 80px;align-items:center;padding:3px 20px;cursor:pointer}
.awb-row:hover{background:rgba(246,246,238,.04)}
.awb-row.sel{background:var(--hi);box-shadow:inset 3px 0 0 var(--green)}
.awb-row.sel .awb-title{font-weight:700}
.awb-colhead{background:var(--panel);color:var(--mint);letter-spacing:1.5px;font-size:11px;padding:7px 20px;cursor:default}
.awb-c{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;padding-right:10px}
.awb-agent{display:flex;gap:8px;align-items:center;min-width:0}
.awb-title,.awb-subname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.awb-mark.needs{color:var(--amber)}.awb-mark.working,.awb-mark.running{color:var(--green)}.awb-mark.idle,.awb-mark.notrun,.awb-mark.done{color:var(--mint)}.awb-mark.failed{color:var(--red)}.awb-mark.deleg{color:var(--green)}
.awb-state.needs,.awb-state.waiting{color:var(--amber)}.awb-state.working,.awb-state.running{color:var(--green)}.awb-state.failed,.awb-state.stalled{color:var(--red)}.awb-state.idle,.awb-state.done{color:var(--mint)}
.awb-proj,.awb-time,.awb-tab,.awb-subs,.dim{color:var(--mint)}
.awb-last{color:var(--cream)}.awb-last.dim{color:var(--mint)}
.awb-tab.go{color:var(--green);cursor:pointer}
.awb-row.sub{padding-left:38px;color:var(--mint)}
.awb-branch{color:var(--mint);opacity:.7}.awb-subname{color:var(--mint)}
.awb-subtype{color:var(--mint);opacity:.7;font-size:11px}
.awb-dup{color:var(--red);font-size:11px}
.awb-warnline{color:var(--red);font-size:11.5px;padding:0 20px 4px 42px}
.awb-group{display:flex;align-items:center;gap:12px;padding:14px 20px 6px;letter-spacing:2px;font-size:11px}
.awb-group.needs{color:var(--amber)}.awb-group.working{color:var(--green)}.awb-group.idle{color:var(--mint)}
.awb-gline{flex:1;height:1px;background:currentColor;opacity:.3}
.awb-more{color:var(--mint);padding:6px 42px;cursor:pointer}
.awb-cards{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;padding:2px 20px 8px}
.awb-card{background:var(--panel);border-left:3px solid var(--mint);padding:8px 12px;cursor:pointer;display:flex;flex-direction:column;gap:4px;min-width:0}
.awb-card.needs{border-color:var(--amber)}.awb-card.working{border-color:var(--green)}.awb-card.notrun{opacity:.6}
.awb-card.sel{outline:1px solid var(--green);background:var(--hi)}
.awb-chead{display:flex;gap:10px;align-items:center}
.awb-cfocus{margin-left:auto;cursor:pointer;color:var(--green)}
.awb-ctitle{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.awb-cmeta{display:flex;gap:10px;align-items:center;font-size:11px;white-space:nowrap;overflow:hidden}
.awb-msg{background:var(--bg);border:1px solid var(--line);padding:4px 8px;font-size:11.5px;color:var(--cream);white-space:normal}
.awb-msg.q{border-color:var(--amber);background:rgba(229,184,92,.1);color:var(--amber)}
.awb-csubs{display:flex;flex-direction:column;gap:2px;font-size:11px}
.awb-csub{display:flex;gap:8px;align-items:center;white-space:nowrap;overflow:hidden}
.awb-cfoot{color:var(--mint);font-size:11px}
.awb-detail{position:relative;background:var(--panel);border-top:1px solid rgba(118,232,118,.5);padding:10px 20px;display:grid;grid-template-columns:1fr 1.4fr 1.2fr;gap:20px;max-height:170px;overflow-y:auto}
.awb-dclose{position:absolute;top:8px;right:16px;color:var(--mint);border:1px solid var(--line);padding:0 8px;cursor:pointer}
.awb-dclose:hover{color:var(--cream);border-color:var(--mint)}
.awb-dsec{min-width:0}
.awb-dhead{display:block;color:var(--green);letter-spacing:2px;font-size:11px;margin-bottom:4px}
.awb-dl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:2px;margin-top:2px}
.awb-btn{border:1px solid var(--green);color:var(--green);padding:1px 10px;cursor:pointer;margin-top:4px}
.awb-row.rl{grid-template-columns:150px 110px 150px 1fr}
.awb-rule2{color:var(--mint);opacity:.75;font-size:11px;padding:0 20px 6px 46px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.awb-chips{display:flex;gap:6px;flex-wrap:wrap;white-space:normal}
.awb-chip{border:1px solid currentColor;border-radius:3px;padding:0 6px;font-size:11px;cursor:pointer;color:var(--cream)}
.awb-chip.needs{color:var(--amber)}.awb-chip.working{color:var(--green)}.awb-chip.idle{color:var(--cream)}.awb-chip.start{color:var(--mint);border-style:dashed}
.awb-row.ty{grid-template-columns:minmax(180px,1.4fr) 120px 170px 70px 90px minmax(150px,1.5fr)}
.awb-row.ty.unused{opacity:.45}
.awb-lane{display:grid;grid-template-columns:200px 1fr;align-items:center;padding:2px 20px;cursor:pointer}
.awb-lanelabel{color:var(--mint);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:10px}
.awb-lanebar{position:relative;height:14px;background:var(--panel)}
.awb-laneticks{position:relative;height:16px;color:var(--mint);font-size:10.5px}
.awb-tick{position:absolute;top:0}.awb-tick.end{transform:translateX(-100%)}
.awb-tl{position:absolute;top:0;bottom:0;width:1px;background:var(--line)}
.awb-bar{position:absolute;top:2px;bottom:2px;background:var(--mint)}
.awb-bar.running{background:var(--green)}.awb-bar.done{background:var(--mint)}.awb-bar.failed{background:var(--red)}
.awb-rsub.pad{padding:4px 20px}
.awb-notice{padding:40px;color:var(--mint)}
.awb-side{background:var(--panel);border-left:1px solid var(--line);padding:18px 22px;display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto}
.awb-rhead{display:flex;justify-content:space-between;align-items:center;margin-top:6px}
.awb-rtitle{letter-spacing:2px;font-size:11px;color:var(--cream)}
.awb-rmeta,.awb-rsub{color:var(--mint);font-size:11px;display:block}
.awb-prov{margin-top:12px}
.awb-provhead{display:flex;justify-content:space-between}
.awb-usable{color:var(--green)}.awb-skipped{color:var(--red)}
.awb-meter{display:grid;grid-template-columns:40px 1fr 44px;align-items:center;gap:10px;margin-top:4px;color:var(--mint)}
.awb-mpct{color:var(--cream);text-align:right}
.awb-track{position:relative;height:12px;background:var(--bg)}
.awb-fill{height:100%;background:var(--green)}.awb-fill.near{background:var(--amber)}.awb-fill.skip{background:var(--red)}
.awb-cut{position:absolute;top:-3px;bottom:-3px;width:1px;background:var(--cream)}
.awb-pace{position:absolute;top:-4px;bottom:-4px;width:0;border-left:2px dotted var(--mint)}
.awb-reset{display:block;color:var(--mint);font-size:11px;padding-left:50px;white-space:nowrap}
.awb-legend{font-size:11px;margin-top:10px}.awb-legend .ok{color:var(--green)}.awb-legend .near{color:var(--amber)}.awb-legend .skip{color:var(--red)}
.awb-rule{height:1px;background:var(--line);margin:14px 0 6px}
.awb-toggle{border:1px solid var(--mint);color:var(--mint);padding:2px 18px}.awb-toggle.on{border-color:var(--green);color:var(--green)}
.awb-step{display:grid;grid-template-columns:130px 1fr;align-items:center;margin-top:6px}
.awb-stepper{display:flex;justify-content:space-between;border:1px solid rgba(246,246,238,.5);background:var(--bg);padding:2px 10px;width:110px}
.awb-stepper .b{cursor:pointer;color:var(--cream);padding:0 4px}
.awb-saverow{display:flex;gap:14px;align-items:center;margin-top:12px}
.awb-save{border:1.5px solid var(--green);color:var(--green);padding:5px 22px;font-weight:700;box-shadow:4px 4px 0 #0f1513;cursor:pointer}
.awb-save.off{border-color:var(--mint);color:var(--mint);opacity:.6;cursor:default}
.awb-foot{display:flex;gap:6px;padding:8px 20px;background:var(--panel);border-top:1px solid var(--line);white-space:pre}
.awb-footr{margin-left:auto;color:var(--mint)}
.awb-srow{display:grid;grid-template-columns:150px 1fr 150px 60px 2fr auto;gap:10px;align-items:center;padding:5px 20px;border-bottom:1px solid var(--line)}
.awb-srow.aged-1h{opacity:.9}.awb-srow.aged-1d{opacity:.75}.awb-srow.aged-3d{opacity:.55}
.awb-stitle{color:var(--cream)}.awb-snext{color:var(--mint)}
.awb-sacts{display:flex;gap:10px}
]] .. table.concat(pos, "\n"))

-- ── wiring ──────────────────────────────────────────────────────
local function boardPane(cx: any): number?
	return guard.findBoard(cx.canvas:list(), TITLE, tern.plugin.id)
end

local function render(cx: any)
	local pane = boardPane(cx)
	if not pane then return end
	local ok, err = pcall(function() cx.canvas:set(pane, { view = view(cx) }) end)
	if not ok then note({ ev = "render_error", err = tostring(err) }) end
end

-- A recorded path can go stale (a bun upgrade): spawning then raises. That is logged and the loop carries on.
local function collect()
	if not config then return end
	safe.call(function()
		tern.process.run({ config.bun, PLUGIN .. "/collect.ts", "--root", ROOT, "--days", tostring(sessDays) }, { timeout_ms = 20000 }, function(r, cx)
			local ok, v = pcall(tern.json.decode, r.stdout)
			if ok and v then col = v else note({ ev = "collect_error", status = r.status, err = string.sub(r.stderr, 1, 300) }) end
			if cx then render(cx) end
		end)
	end, function(err) note({ ev = "collect_error", err = err }) end)
end

local function fetchUsage()
	if not config then return end
	safe.call(function()
		tern.process.run({ config.omp, "usage", "--json" }, { timeout_ms = 30000 }, function(r, cx)
			local ok, v = pcall(tern.json.decode, r.stdout)
			if ok and v then usage = v end
			if cx then render(cx) end
		end)
	end, function(err) note({ ev = "collect_error", err = err }) end)
end

-- Re-armed every tick (tern.timer fires once). While no board canvas is open nothing is collected.
local ticks = 0
local function loop()
	tern.timer(5000, function(cx)
		loop() -- first, so nothing below can end the loop
		ticks += 1
		if cx and boardPane(cx) then
			collect()
			if ticks % 12 == 0 then fetchUsage() end
			render(cx)
		end
	end)
end

local function openBoard(cx: any)
	tern.kv.set("openedAt", tern.now())
	local pane, err = cx.canvas:open({ title = TITLE, view = view(cx), how = "tab", focus = true, about = "Every omp agent on this machine: state, subagents, delegations, provider limits." })
	note({ ev = "opened", pane = pane, err = err })
end

local function run()
	collect()
	fetchUsage()
	if not looping then
		looping = true
		loop()
	end
end

local function start(cx: any)
	local what = guard.decide(started, boardPane(cx), tern.kv.get("openedAt"), tern.now())
	if what == "skip" then return end
	started = true
	note({ ev = "start", what = what })
	if what == "refuse" then return end
	if what == "open" then openBoard(cx) end
	run()
end

tern.on("canvas_action", function(ev: any, cx: any)
	note({ ev = "click", act = ev.act, value = ev.value, node = ev.node })
	if ev.act == "sel" then
		selected = if selected == ev.value then nil else ev.value
	elseif ev.act == "deselect" then
		selected = nil
	elseif ev.act == "focus" then
		local target = tonumber(ev.value)
		if target then
			for _, a in cx.agents:list() do
				if a.pane == target and a.parked then cx.layout:unpark(target) end
			end
			local ok, e = pcall(function() cx.layout:focus(target :: number) end)
			note({ ev = "focus", target = target, ok = ok, err = if ok then nil else tostring(e) })
		end
	elseif ev.act == "start" then
		for _, r in (col and col.registry) or {} do
			if r.key == ev.value and r.launch then
				local ok, e = pcall(function() cx.layout:new_tab({ cwd = r.cwd, command = r.launch }) end)
				note({ ev = "start", key = r.key, ok = ok, err = if ok then nil else tostring(e) })
			end
		end
	elseif ev.act == "view" then
		viewMode = if ev.value == "roles" or ev.value == "cards" or ev.value == "sessions" then ev.value else "table"
	elseif ev.act == "jump" or ev.act == "nextwait" then
		local byPane = {}
		for _, a in cx.agents:list() do byPane[a.pane] = a end
		local rows = (col and col.sessions) or {}
		local target = nil
		if ev.act == "nextwait" then
			target = sessions.nextWaiting(rows, function(r) return sessions.status(r, r.pane and byPane[r.pane]) end)
		else
			for _, r in rows do if r.id == ev.value then target = r end end
		end
		if target and target.pane then
			if byPane[target.pane] and byPane[target.pane].parked then cx.layout:unpark(target.pane) end
			local ok, e = pcall(function() cx.layout:focus(target.pane) end)
			note({ ev = "jump", id = target.id, pane = target.pane, ok = ok, err = if ok then nil else tostring(e) })
		elseif target and config then
			local cmd = sessions.resumeCommand(target, (col and col.registry) or {}, (col and col.root) or ROOT, config.omp)
			local ok, e = pcall(function() cx.layout:new_tab({ cwd = target.cwd, command = cmd }) end)
			note({ ev = "resume", id = target.id, ok = ok, err = if ok then nil else tostring(e) })
		end
	elseif ev.act == "done" or ev.act == "reopen" then
		local marks = readState("marks.json")
		marks[ev.value] = if ev.act == "done" then nowMs() else nil
		writeState("marks.json", marks)
		collect()
	elseif ev.act == "classify" and config and not classifying[ev.value] then
		for _, r in (col and col.sessions) or {} do
			if r.id == ev.value and r.recap ~= "" then
				classifying[r.id], classifyErr[r.id] = true, nil
				local id, recapAt = r.id, r.recapAt
				tern.process.run({ config.omp, "-p", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-session", "--model", "@smol", sessions.CLASSIFY_PROMPT .. r.recap }, { timeout_ms = 60000 }, function(res, cx2)
					classifying[id] = nil
					local status = if res.status == 0 then sessions.parseClassify(res.stdout) else nil
					if status then
						local c = readState("classify.json")
						c[id] = { recapAt = recapAt, status = status, at = nowMs() }
						writeState("classify.json", c)
					else
						classifyErr[id] = true
						note({ ev = "classify_error", id = id, status = res.status, out = string.sub(res.stdout .. res.stderr, 1, 200) })
					end
					collect()
					if cx2 then render(cx2) end
				end)
			end
		end
	elseif ev.act == "days" then
		sessDays = tonumber(ev.value) or 7
		collect()
	elseif ev.act == "showdone" then
		showDone = not showDone
	elseif ev.act == "group" then
		groupBy = if groupBy == "project" then "state" else "project"
	elseif ev.act == "more" then
		showAllIdle = not showAllIdle
	elseif ev.act == "short" or ev.act == "week" then
		local base = pending[ev.act] or (col and col.routing[ev.act]) or (if ev.act == "short" then 95 else 80)
		pending[ev.act] = math.clamp(base + (tonumber(ev.value) or 0), 5, 100)
		confirmSave, saveMsg = false, nil
	elseif ev.act == "save" then
		confirmSave, saveMsg = true, nil
	elseif ev.act == "savecancel" then
		confirmSave = false
	elseif ev.act == "saveok" and confirmSave and col and col.routing.on then
		confirmSave = false
		local s = math.floor(pending.short or col.routing.short)
		local w = math.floor(pending.week or col.routing.week)
		saveMsg = "saving " .. s .. " / " .. w .. "…"
		tern.process.run({ ROOT .. "/setup", "routing", "limits", tostring(s), tostring(w) }, { cwd = ROOT, env = childEnv(), timeout_ms = 60000 }, function(res, cx2)
			note({ ev = "routing_limits", short = s, week = w, status = res.status, err = string.sub(res.stderr, 1, 300) })
			if res.status == 0 then
				pending.short, pending.week = nil, nil
				saveMsg = "saved " .. s .. " / " .. w .. " · restart agents to pick it up"
			else
				saveMsg = "failed: " .. (string.match(res.stderr, "[^\n]+") or ("exit " .. res.status))
			end
			collect()
			if cx2 then render(cx2) end
		end)
	end
	render(cx)
	return true
end)


-- Palette: "Agents board" focuses the open board, or opens it again after it was closed.
tern.command({
	id = "open",
	title = "Agents board",
	icon = "sparkle",
	group = "agent-workspace",
	run = function(cx)
		local pane = boardPane(cx)
		if pane then
			pcall(function() cx.layout:focus(pane) end)
			return
		end
		openBoard(cx)
		run()
	end,
})

tern.on("window_start", function(cx) start(cx) end)
tern.timer(300, function(cx) if cx then start(cx) end end)
