-- Pure decisions for the sessions view: live status, order, resume command, classify answer.
local sessions = {}

sessions.GROUPS = { "needs", "waiting", "agent-done", "working", "in-progress", "none", "done" }
local RANK = {}
for i, g in sessions.GROUPS do RANK[g] = i end

function sessions.shq(s: string): string
	return "'" .. (string.gsub(s, "'", "'\\''")) .. "'"
end

-- Spec rules: 1 (mark) first, then Tern's live state (2–3), then the collector's base status (4–7).
function sessions.status(row: any, agent: any?): string
	if row.base.status == "done" then return "done" end
	if agent and (agent.state == "waiting_input" or agent.alert) then return "needs" end
	if agent and (agent.state == "working" or agent.busy) then return "working" end
	return row.base.status
end

function sessions.sort(rows: { any }, statusOf: (any) -> string)
	table.sort(rows, function(x, y)
		local rx, ry = RANK[statusOf(x)] or 99, RANK[statusOf(y)] or 99
		if rx ~= ry then return rx < ry end
		return x.active < y.active
	end)
end

function sessions.nextWaiting(rows: { any }, statusOf: (any) -> string): any?
	local best = nil
	for _, r in rows do
		local s = statusOf(r)
		if s == "needs" or s == "waiting" then
			if not best or RANK[s] < RANK[statusOf(best)] or (s == statusOf(best) and r.active < best.active) then best = r end
		end
	end
	return best
end

-- A role session resumes through its own launch line (it carries --session-dir, role.md and overlay.yml). An older
-- session in a role's checkout resumes under that role, read-only first, so it keeps the role's limits; anything else
-- through ./omp.
function sessions.resumeCommand(row: any, registry: { any }, root: string, omp: string): string
	local org, project, role = string.match(row.slug or "", "^([^.]+)%.([^.]+)%.([^.]+)$")
	local key = if org then org .. "/" .. project .. "/" .. role else nil
	local pick = nil
	for _, r in registry do
		if r.launch and (r.key == key or (row.slug == "legacy" and r.cwd == row.cwd and (not pick or (pick.writes and not r.writes)))) then
			pick = r
			if r.key == key then break end
		end
	end
	if pick then return pick.launch .. " --resume " .. sessions.shq(row.file) end
	-- Tern runs `command` in the login shell, and nushell refuses a quoted path as the program: start with a bare word (env).
	return "env AGENT_WORKSPACE_OMP=" .. sessions.shq(omp) .. " " .. sessions.shq(root .. "/omp") .. " --resume " .. sessions.shq(row.file)
end

sessions.CLASSIFY_PROMPT = "Classify the state of the work in the session summary below. Answer with exactly one word: "
	.. "done (the requested work is finished), waiting (blocked on the user: a decision, an approval or a message to send), "
	.. "or working (the agent still has steps of its own).\n\nSummary:\n"

function sessions.parseClassify(out: string): string?
	local w = string.lower(string.match(out or "", "%a+") or "")
	return if w == "done" or w == "waiting" or w == "working" then w else nil
end

return sessions
