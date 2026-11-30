--!strict
-- Path helpers. No `tern` references: tested with the luau CLI.
local paths = {}

-- The plugin lives at <workspace>/core/adapters/terminal/tern/dashboard; the workspace root is five folders up.
function paths.workspaceRoot(pluginDir: string): string?
	local root = string.gsub(pluginDir, "/+$", "")
	for _ = 1, 5 do
		local up = string.match(root, "^(.*)/[^/]+$")
		if up == nil then
			return nil
		end
		root = up
	end
	return if root == "" then nil else root
end

function paths.dirname(path: string): string?
	return string.match(path, "^(.+)/[^/]*$")
end

-- PATH for child processes: the folders of the given tool paths first, each once, then the inherited PATH.
function paths.childPath(tools: { string }, inherited: string): string
	local out, seen = {}, {}
	for _, tool in tools do
		local dir = paths.dirname(tool)
		if dir ~= nil and not seen[dir] then
			seen[dir] = true
			table.insert(out, dir)
		end
	end
	table.insert(out, inherited)
	return table.concat(out, ":")
end

return paths
