--!strict
-- The one-board rule. A Tern plugin reloads whenever a file in its folder changes, and every window runs the
-- plugin: without this the first spike opened ~178 tabs. No `tern` references: tested with the luau CLI.
local guard = {}

guard.REOPEN_MS = 5000 -- another VM opened a board this recently: leave it be

-- skip: this VM already started. reuse: a board canvas exists, adopt it. refuse: another VM is opening one right now
-- (a flag from the future is from before a restart: tern.now() starts over, so it is stale).
function guard.decide(started: boolean, existingPane: number?, openedAt: number?, now: number): string
	if started then
		return "skip"
	end
	if existingPane ~= nil then
		return "reuse"
	end
	if openedAt ~= nil and now >= openedAt and now - openedAt < guard.REOPEN_MS then
		return "refuse"
	end
	return "open"
end

-- The pane of this plugin's own board canvas. Matching the owner too keeps another plugin's canvas with the same
-- title (the throwaway spike) from being adopted.
function guard.findBoard(canvases: { { title: string, owner: string, pane: number } }, title: string, owner: string): number?
	for _, c in canvases do
		if c.title == title and c.owner == owner then
			return c.pane
		end
	end
	return nil
end

return guard
