local M = {}

local STATE = "idle"

--- A helper function
local function helper()
	return STATE
end

--- Module method
function M.run()
	helper()
end

function M.stop()
end

return M
