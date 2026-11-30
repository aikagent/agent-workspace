local paths = require("../lib/paths")

local failures = 0
local function check(name: string, ok: boolean)
	if ok then
		print("ok   " .. name)
	else
		failures += 1
		print("FAIL " .. name)
	end
end

check("the workspace root is five folders above the plugin", paths.workspaceRoot("/w/core/adapters/terminal/tern/dashboard") == "/w")
check("a trailing slash makes no difference", paths.workspaceRoot("/w/core/adapters/terminal/tern/dashboard/") == "/w")
check("a path with spaces", paths.workspaceRoot("/my work/aw/core/adapters/terminal/tern/dashboard") == "/my work/aw")
check("a plugin too close to the top has no workspace", paths.workspaceRoot("/tern/dashboard") == nil)
check("the folder holding the bun binary", paths.dirname("/opt/bin/bun") == "/opt/bin")
check("a bare name has no folder", paths.dirname("bun") == nil)

-- PATH for ./setup: the folders of the recorded tools come first (Tern.app's PATH has neither bun nor omp)
check("bun's and omp's folders precede the inherited PATH", paths.childPath({ "/b/bun", "/o/omp" }, "/usr/bin:/bin") == "/b:/o:/usr/bin:/bin")
check("two tools in one folder add it once", paths.childPath({ "/opt/bin/bun", "/opt/bin/omp" }, "/usr/bin") == "/opt/bin:/usr/bin")
check("a bare tool name adds nothing", paths.childPath({ "bun", "/o/omp" }, "/usr/bin") == "/o:/usr/bin")
check("no tools: the inherited PATH unchanged", paths.childPath({}, "/usr/bin") == "/usr/bin")

if failures > 0 then
	error(failures .. " failed")
end
