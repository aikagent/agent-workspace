local guard = require("../lib/guard")

local failures = 0
local function check(name: string, ok: boolean)
	if ok then
		print("ok   " .. name)
	else
		failures += 1
		print("FAIL " .. name)
	end
end

check("a VM that already started does nothing", guard.decide(true, nil, nil, 1000) == "skip")
check("an existing board canvas is reused, never a second one", guard.decide(false, 7, nil, 1000) == "reuse")
check("the same VM flag wins over an existing canvas", guard.decide(true, 7, nil, 1000) == "skip")
check("another VM opened a board a moment ago: refuse", guard.decide(false, nil, 900, 1000) == "refuse")
check("an old open flag does not block a new board", guard.decide(false, nil, 900, 900 + guard.REOPEN_MS) == "open")
check("nothing there: open", guard.decide(false, nil, nil, 1000) == "open")
check("an open flag from before a restart (clock went back) does not block", guard.decide(false, nil, 900000, 1000) == "open")
check("a canvas found beats a recent open flag", guard.decide(false, 7, 900, 1000) == "reuse")

-- finding the board's own canvas
local T = "agent-workspace · mission control"
check("the board's own canvas is found", guard.findBoard({ { title = T, owner = "agents-board", pane = 7 } }, T, "agents-board") == 7)
check("another plugin's canvas with the same title (the spike) is never adopted", guard.findBoard({ { title = T, owner = "aw-board-spike2", pane = 7 } }, T, "agents-board") == nil)
check("the own canvas is picked next to a foreign one", guard.findBoard({ { title = T, owner = "aw-board-spike2", pane = 7 }, { title = T, owner = "agents-board", pane = 9 } }, T, "agents-board") == 9)
check("a canvas with another title is ignored", guard.findBoard({ { title = "other", owner = "agents-board", pane = 7 } }, T, "agents-board") == nil)
check("no canvases", guard.findBoard({}, T, "agents-board") == nil)

if failures > 0 then
	error(failures .. " failed")
end
