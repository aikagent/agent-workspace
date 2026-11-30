local safe = require("../lib/safe")

local failures = 0
local function check(name: string, ok: boolean)
	if ok then
		print("ok   " .. name)
	else
		failures += 1
		print("FAIL " .. name)
	end
end

local seen: { string } = {}
local function onError(e: string)
	table.insert(seen, e)
end

check("a call that works returns true and reports nothing", safe.call(function() end, onError) == true and #seen == 0)
check("a call that raises returns false and reports the error", safe.call(function() error("spawn failed") end, onError) == false and #seen == 1 and string.find(seen[1], "spawn failed", 1, true) ~= nil)
check("the error never escapes", pcall(safe.call, function() error("boom") end, onError) == true)

if failures > 0 then
	error(failures .. " failed")
end
