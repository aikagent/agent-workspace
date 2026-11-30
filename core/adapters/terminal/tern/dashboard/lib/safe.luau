--!strict
-- Runs a call that may raise (spawning a recorded tool whose path went stale) without ending the caller.
-- No `tern` references: tested with the luau CLI.
local safe = {}

function safe.call(fn: () -> (), onError: (string) -> ()): boolean
	local ok, err = pcall(fn)
	if not ok then
		onError(tostring(err))
	end
	return ok
end

return safe
