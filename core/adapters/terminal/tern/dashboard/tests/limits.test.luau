local limits = require("../lib/limits")

local failures = 0
local function check(name: string, ok: boolean)
	if ok then
		print("ok   " .. name)
	else
		failures += 1
		print("FAIL " .. name)
	end
end

local HOUR = 3600000
local DAY = 24 * HOUR

-- window length: durationMs first, else the id ("7d", "limit_7d", "5h"), else the label
check("durationMs wins over the id", limits.windowMs({ durationMs = 5 * HOUR, id = "7d" }, "x") == 5 * HOUR)
check("a weekly window without durationMs reads 7d from its id", limits.windowMs({ id = "7d" }, nil) == 7 * DAY)
check("limit_7d reads as seven days", limits.windowMs({ id = "limit_7d" }, nil) == 7 * DAY)
check("5h reads as five hours", limits.windowMs({ id = "5h" }, nil) == 5 * HOUR)
check("falls back to the label when there is no window id", limits.windowMs({}, "weekly 7d") == 7 * DAY)
check("no window at all falls back to the label", limits.windowMs(nil, "5h") == 5 * HOUR)
check("an id without a length is unknown (0)", limits.windowMs({ id = "weekly" }, nil) == 0)
check("a zero durationMs falls through to the id", limits.windowMs({ durationMs = 0, id = "7d" }, nil) == 7 * DAY)

-- meter label
check("under a day: hours", limits.meterLabel(5 * HOUR, "Session") == "5h")
check("a day or more: days", limits.meterLabel(7 * DAY, "Weekly") == "7d")
check("unknown length keeps the provider's label", limits.meterLabel(0, "Credits") == "Credits")
check("unknown length and no label: ?", limits.meterLabel(0, nil) == "?")
check("a fable limit is labelled fable whatever its length", limits.meterLabel(7 * DAY, "Fable weekly") == "fable")

-- pace: share of the window elapsed now
check("half way through the window is 50", limits.pace(1000 + 5 * HOUR / 2, 5 * HOUR, 1000) == 50)
check("just reset is 0", limits.pace(1000 + 5 * HOUR, 5 * HOUR, 1000) == 0)
check("about to reset is 100", limits.pace(1000, 5 * HOUR, 1000) == 100)
check("a reset in the past clamps to 100", limits.pace(0, 5 * HOUR, 1000) == 100)
check("a reset further away than the window clamps to 0", limits.pace(1000 + 8 * HOUR, 5 * HOUR, 1000) == 0)
check("no reset time: no pace mark", limits.pace(nil, 5 * HOUR, 1000) == nil)
check("unknown window length: no pace mark", limits.pace(5000, 0, 1000) == nil)

if failures > 0 then
	error(failures .. " failed")
end
