--!strict
-- Pure helpers for the provider-limit meters. No `tern` references: tested with the luau CLI.
local limits = {}

local HOUR = 3600000
local DAY = 24 * HOUR

export type Window = { durationMs: number?, id: string? }

function limits.pct(n: number): number
	return math.clamp(math.floor(n + 0.5), 0, 100)
end

-- Length of a limit window in ms; 0 when unknown. Some providers omit durationMs on weekly windows,
-- so the length is read from the window id ("7d", "limit_7d", "5h"), then from the label.
function limits.windowMs(window: Window?, label: string?): number
	local dur = if window and window.durationMs then window.durationMs else 0
	if dur > 0 then
		return dur
	end
	local text = if window and window.id then window.id else (label or "")
	local n, unit = string.match(text, "(%d+)([hd])")
	if n == nil then
		return 0
	end
	return (tonumber(n) :: number) * (if unit == "h" then HOUR else DAY)
end

-- One meter per window length ("5h", "7d"); a Fable limit gets its own meter whatever its length.
function limits.meterLabel(dur: number, label: string?): string
	if string.find(string.lower(label or ""), "fable", 1, true) then
		return "fable"
	end
	if dur <= 0 then
		return label or "?"
	end
	return if dur < DAY then math.floor(dur / HOUR + 0.5) .. "h" else math.floor(dur / DAY + 0.5) .. "d"
end

-- Where even use would be now: the elapsed share of the window, 0-100. nil when the reset time or length is unknown.
function limits.pace(resetsAt: number?, dur: number, now: number): number?
	if resetsAt == nil or dur <= 0 then
		return nil
	end
	return limits.pct((1 - (resetsAt - now) / dur) * 100)
end

return limits
