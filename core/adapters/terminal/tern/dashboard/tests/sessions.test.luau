local sessions = require("../lib/sessions")

local failures = 0
local function check(name: string, ok: boolean)
	if ok then print("ok   " .. name) else failures += 1; print("FAIL " .. name) end
end

local function row(id, status, active, over)
	local r = { id = id, file = "/h/s/" .. id .. ".jsonl", slug = "main", cwd = "/w/ws", active = active, base = { status = status, source = "recap" } }
	for k, v in over or {} do r[k] = v end
	return r
end

-- status
check("a done mark beats a waiting agent", sessions.status(row("a", "done", 1), { state = "waiting_input" }) == "done")
check("tern waiting input is needs", sessions.status(row("a", "waiting", 1), { state = "waiting_input" }) == "needs")
check("tern alert is needs", sessions.status(row("a", "waiting", 1), { state = "idle", alert = true }) == "needs")
check("tern working is working", sessions.status(row("a", "waiting", 1), { state = "working" }) == "working")
check("no live agent keeps the base status", sessions.status(row("a", "agent-done", 1), nil) == "agent-done")

-- order
local rows = { row("w2", "waiting", 20), row("d", "done", 1), row("w1", "waiting", 10), row("n", "none", 5) }
local st = function(r) return sessions.status(r, nil) end
sessions.sort(rows, st)
check("groups, then oldest first", rows[1].id == "w1" and rows[2].id == "w2" and rows[3].id == "n" and rows[4].id == "d")
check("next waiting is the oldest waiting", sessions.nextWaiting(rows, st).id == "w1")
check("nothing waiting gives nil", sessions.nextWaiting({ row("d", "done", 1) }, st) == nil)

-- resume
local reg = { { key = "acme/shop/dev", launch = "omp --cwd '/w/ws/projects/acme/shop/app' --session-dir '/h/s/acme.shop.dev'" } }
check(
	"a role session resumes through its launch line",
	sessions.resumeCommand(row("r", "waiting", 1, { slug = "acme.shop.dev", file = "/h/s/acme.shop.dev/1.jsonl" }), reg, "/w/ws", "/bin/omp")
		== "omp --cwd '/w/ws/projects/acme/shop/app' --session-dir '/h/s/acme.shop.dev' --resume '/h/s/acme.shop.dev/1.jsonl'"
)
check(
	"main sessions resume through the launcher, as a bare first word any login shell runs (nushell takes no quoted program)",
	sessions.resumeCommand(row("m", "waiting", 1), reg, "/w/ws", "/bin/omp")
		== "env AGENT_WORKSPACE_OMP='/bin/omp' '/w/ws/omp' --resume '/h/s/m.jsonl'"
)
local shared = {
	{ key = "acme/shop/dev", cwd = "/w/ws/projects/acme/shop/app", writes = true, launch = "omp DEV" },
	{ key = "acme/shop/support", cwd = "/w/ws/projects/acme/shop/app", writes = false, launch = "omp SUPPORT" },
}
check(
	"an older session in a role's checkout resumes under that role, read-only first",
	sessions.resumeCommand(row("l", "waiting", 1, { slug = "legacy", cwd = "/w/ws/projects/acme/shop/app", file = "/o/l.jsonl" }), shared, "/w/ws", "/bin/omp")
		== "omp SUPPORT --resume '/o/l.jsonl'"
)
check(
	"an older session outside any role's checkout resumes through the launcher",
	sessions.resumeCommand(row("l", "waiting", 1, { slug = "legacy", cwd = "/w/ws", file = "/o/l.jsonl" }), shared, "/w/ws", "/bin/omp")
		== "env AGENT_WORKSPACE_OMP='/bin/omp' '/w/ws/omp' --resume '/o/l.jsonl'"
)
check(
	"resume command quotes paths with spaces and quotes",
	sessions.resumeCommand(row("q", "waiting", 1, { file = "/h/it's here/q.jsonl" }), {}, "/w/my ws", "/bin/omp")
		== "env AGENT_WORKSPACE_OMP='/bin/omp' '/w/my ws/omp' --resume '/h/it'\\''s here/q.jsonl'"
)

-- classify
check("classify answer: one word", sessions.parseClassify("Working.\n") == "working")
check("classify answer: unknown is nil", sessions.parseClassify("maybe") == nil)
check("classify prompt names the three answers", string.find(sessions.CLASSIFY_PROMPT, "done", 1, true) ~= nil and string.find(sessions.CLASSIFY_PROMPT, "waiting", 1, true) ~= nil)

if failures > 0 then error(failures .. " failed") end
