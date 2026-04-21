local M = {}

-- State
local compass_buf = nil
local compass_win = nil
local source_buf = nil
local source_file = nil
local autocmd_group = nil
local updating = false
local previewing = false -- guard: don't update compass during preview
local last_search = nil ---@type string|nil

-- Cached graph data for the project
local graph_cache = nil ---@type {nodes: table[], edges: table[], root: string}|nil
local graph_root = nil ---@type string|nil

-- Current compass data
local center_sym = nil ---@type table|nil -- the focused symbol
local callers = {} ---@type table[] -- symbols that call center
local callees = {} ---@type table[] -- symbols center calls
local flat_list = {} ---@type {sym: table, kind: "caller"|"callee"|"header"|"center", text: string}[]
local focus_idx = 1

-- Kind icons
local KIND_ICONS = {
	["function"] = "󰊕",
	method = "󰊕",
	variable = "󰀫",
	class = "󰠱",
	interface = "󰜰",
	type = "󰊄",
	enum = "󰕘",
	enum_member = "󰎠",
	property = "󰜢",
	namespace = "󰅩",
	module = "󰏗",
}

local KIND_HL = {
	["function"] = "Function",
	method = "Function",
	variable = "Identifier",
	class = "Type",
	interface = "Type",
	type = "Type",
	enum = "Type",
	enum_member = "Constant",
	property = "Identifier",
	namespace = "Include",
	module = "Directory",
}

local function get_config()
	return require("codemap").config
end

--- Truncate a string to fit within a display width, unicode-safe
---@param str string
---@param max_width number
---@return string
local function truncate(str, max_width)
	if vim.api.nvim_strwidth(str) <= max_width then
		return str
	end
	local chars = vim.fn.split(str, "\\zs")
	local result = {}
	local w = 0
	for _, c in ipairs(chars) do
		local cw = vim.api.nvim_strwidth(c)
		if w + cw + 1 > max_width then
			break
		end
		table.insert(result, c)
		w = w + cw
	end
	return table.concat(result) .. "…"
end

--- Shorten a file path for display
---@param path string
---@return string
local function short_file(path)
	-- Just show the filename
	return path:match("[^/]+$") or path
end

--- Find the best project root for a file.
--- Walks up from the file looking for package.json (monorepo package boundary).
--- Falls back to git root.
---@param file string
---@return string|nil
local function find_project_root(file)
	local dir = vim.fn.fnamemodify(file, ":h")

	-- Walk up looking for package.json with a src/ dir
	local current = dir
	for _ = 1, 20 do
		if vim.fn.filereadable(current .. "/package.json") == 1
			and vim.fn.isdirectory(current .. "/src") == 1 then
			return current
		end
		local parent = vim.fn.fnamemodify(current, ":h")
		if parent == current then break end
		current = parent
	end

	-- Fall back to git root
	local git_root = vim.fn.systemlist("git -C " .. vim.fn.shellescape(dir) .. " rev-parse --show-toplevel")[1]
	if vim.v.shell_error ~= 0 or not git_root then
		return nil
	end
	return git_root:gsub("/$", "")
end

--- Build or retrieve the call graph for the project
---@param file string -- current file, used to find project root
---@return table|nil -- {nodes, edges}
local function get_graph(file)
	local root = find_project_root(file)
	if not root then return nil end

	-- Check cache
	if graph_cache and graph_root == root then
		return graph_cache
	end

	-- Build graph scoped to the src/ directory if it exists
	local graph_dir = "."
	if vim.fn.isdirectory(root .. "/src") == 1 then
		graph_dir = "src"
	end

	local cfg = get_config()
	local result = vim.system({ cfg.bin, "graph", graph_dir, "--kind=call" }, { text = true, cwd = root }):wait()
	if result.code ~= 0 then
		return nil
	end

	local ok, parsed = pcall(vim.json.decode, result.stdout)
	if not ok then
		return nil
	end

	graph_cache = parsed
	graph_root = root
	return graph_cache
end

--- Find the outline symbol that best matches the cursor position
---@param graph_data table
---@param file string -- relative path
---@param line number -- 0-indexed
---@return table|nil
local function find_symbol_at(graph_data, file, line)
	local best = nil
	local best_span = math.huge

	for _, node in ipairs(graph_data.nodes) do
		if node.file == file and node.kind ~= "module" then
			local s = node.range.start.line
			local e = node.range["end"].line
			if line >= s and line <= e then
				local span = e - s
				if span < best_span then
					best = node
					best_span = span
				end
			end
		end
	end
	return best
end

--- Get callers and callees for a symbol
---@param graph_data table
---@param sym_id string
---@return table[], table[] -- callers, callees
local function get_neighbors(graph_data, sym_id)
	local caller_list = {}
	local callee_list = {}
	local node_index = {}

	for _, node in ipairs(graph_data.nodes) do
		node_index[node.id] = node
	end

	-- Deduplicate edges (same caller→callee pair)
	local seen_callers = {}
	local seen_callees = {}

	for _, edge in ipairs(graph_data.edges) do
		if edge.kind == "call" then
			if edge.dst_id == sym_id and not seen_callers[edge.src_id] then
				seen_callers[edge.src_id] = true
				local src = node_index[edge.src_id]
				if src then
					table.insert(caller_list, src)
				end
			end
			if edge.src_id == sym_id and not seen_callees[edge.dst_id] then
				seen_callees[edge.dst_id] = true
				local dst = node_index[edge.dst_id]
				if dst then
					table.insert(callee_list, dst)
				end
			end
		end
	end

	-- Sort by file then name
	local function sort_by_name(a, b)
		if a.file ~= b.file then return a.file < b.file end
		return a.name < b.name
	end
	table.sort(caller_list, sort_by_name)
	table.sort(callee_list, sort_by_name)

	return caller_list, callee_list
end

--- Build the flat display list
local function build_flat_list()
	flat_list = {}

	if not center_sym then return end

	-- Center symbol
	table.insert(flat_list, { sym = center_sym, kind = "center", text = "" })

	-- Callers section
	if #callers > 0 then
		table.insert(flat_list, { sym = center_sym, kind = "header", text = "↑ callers" })
		for _, c in ipairs(callers) do
			table.insert(flat_list, { sym = c, kind = "caller", text = "" })
		end
	end

	-- Callees section
	if #callees > 0 then
		table.insert(flat_list, { sym = center_sym, kind = "header", text = "↓ callees" })
		for _, c in ipairs(callees) do
			table.insert(flat_list, { sym = c, kind = "callee", text = "" })
		end
	end
end

--- Map from flat_list index to the line number in the rendered buffer
local idx_to_line = {} ---@type table<number, number>

--- Render the compass buffer
local function render()
	if not compass_buf or not vim.api.nvim_buf_is_valid(compass_buf) then return end
	if updating then return end
	updating = true

	local lines = {}
	local highlights = {} ---@type {line: number, col_start: number, col_end: number, hl: string}[]
	local width = get_config().compass_width or 40
	idx_to_line = {}

	-- Header
	local header = " compass"
	table.insert(lines, header)
	table.insert(lines, string.rep("─", width))
	table.insert(highlights, { line = 0, col_start = 0, col_end = -1, hl = "Title" })
	table.insert(highlights, { line = 1, col_start = 0, col_end = -1, hl = "WinSeparator" })

	if #flat_list == 0 then
		table.insert(lines, "  (no symbol at cursor)")
		table.insert(highlights, { line = 2, col_start = 0, col_end = -1, hl = "Comment" })
	end

	for i, item in ipairs(flat_list) do
		local is_focused = (i == focus_idx)
		local marker = is_focused and "▸" or " "

		if item.kind == "center" then
			local icon = KIND_ICONS[item.sym.kind] or "·"
			local sig = item.sym.signature
			if sig then
				sig = sig:gsub("\n", " "):gsub("%s+", " ")
			end
			local line = " " .. icon .. " " .. item.sym.name .. (sig and (" " .. sig) or "")
			line = truncate(line, width - 1)
			local ln = #lines
			idx_to_line[i] = ln
			table.insert(lines, line)
			local hl = KIND_HL[item.sym.kind] or "Normal"
			local name_pos = line:find(item.sym.name, 1, true)
			if name_pos then
				table.insert(highlights, {
					line = ln,
					col_start = name_pos - 1,
					col_end = name_pos - 1 + #item.sym.name,
					hl = hl,
				})
			end

		elseif item.kind == "header" then
			-- Blank line before section
			table.insert(lines, "")
			local ln = #lines
			idx_to_line[i] = ln
			local hdr_line = " " .. item.text
			table.insert(lines, hdr_line)
			table.insert(highlights, { line = ln, col_start = 0, col_end = -1, hl = "Comment" })

		elseif item.kind == "caller" or item.kind == "callee" then
			local icon = KIND_ICONS[item.sym.kind] or "·"
			local file_part = short_file(item.sym.file)
			local arrow = item.kind == "caller" and "← " or "→ "
			local line = marker .. " " .. arrow .. icon .. " " .. item.sym.name .. "  " .. file_part
			line = truncate(line, width - 1)
			local ln = #lines
			idx_to_line[i] = ln
			table.insert(lines, line)

			if is_focused then
				table.insert(highlights, { line = ln, col_start = 0, col_end = -1, hl = "CursorLine" })
			end

			-- Arrow highlight
			local arrow_pos = line:find(arrow, 1, true)
			if arrow_pos then
				local arrow_hl = item.kind == "caller" and "DiagnosticInfo" or "DiagnosticHint"
				table.insert(highlights, {
					line = ln,
					col_start = arrow_pos - 1,
					col_end = arrow_pos - 1 + #arrow,
					hl = arrow_hl,
				})
			end

			-- Name highlight
			local hl = KIND_HL[item.sym.kind] or "Normal"
			local name_pos = line:find(item.sym.name, 1, true)
			if name_pos then
				table.insert(highlights, {
					line = ln,
					col_start = name_pos - 1,
					col_end = name_pos - 1 + #item.sym.name,
					hl = hl,
				})
			end

			-- File part dimmed
			local file_pos = line:find(file_part, 1, true)
			if file_pos then
				table.insert(highlights, {
					line = ln,
					col_start = file_pos - 1,
					col_end = file_pos - 1 + #file_part,
					hl = "Comment",
				})
			end
		end
	end

	vim.bo[compass_buf].modifiable = true
	vim.api.nvim_buf_set_lines(compass_buf, 0, -1, false, lines)
	vim.bo[compass_buf].modifiable = false

	-- Apply highlights
	local ns = vim.api.nvim_create_namespace("codemap_compass")
	vim.api.nvim_buf_clear_namespace(compass_buf, ns, 0, -1)
	for _, hl in ipairs(highlights) do
		if hl.line < #lines then
			vim.api.nvim_buf_add_highlight(compass_buf, ns, hl.hl, hl.line, hl.col_start, hl.col_end)
		end
	end

	-- Position cursor
	if compass_win and vim.api.nvim_win_is_valid(compass_win) then
		local target_line = (idx_to_line[focus_idx] or 2) + 1 -- +1 for 1-indexed
		if target_line > #lines then target_line = #lines end
		if target_line < 1 then target_line = 1 end
		vim.api.nvim_win_set_cursor(compass_win, { target_line, 0 })
	end

	updating = false
end

--- Move focus
local function set_focus(idx)
	-- Skip header items
	while idx >= 1 and idx <= #flat_list and (flat_list[idx].kind == "header" or flat_list[idx].kind == "center") do
		if idx > focus_idx then
			idx = idx + 1
		elseif idx < focus_idx then
			idx = idx - 1
		else
			break
		end
	end
	if idx < 1 then idx = 1 end
	if idx > #flat_list then idx = #flat_list end
	if idx == focus_idx then return end
	focus_idx = idx
	render()
end

--- Jump to the focused caller/callee in source
local function jump_to_symbol()
	local item = flat_list[focus_idx]
	if not item or (item.kind ~= "caller" and item.kind ~= "callee") then return end

	local sym = item.sym
	local file = sym.file

	-- Resolve to absolute
	local abs
	if graph_root then
		abs = graph_root .. "/" .. file
	else
		abs = vim.fn.fnamemodify(file, ":p")
	end

	if vim.fn.filereadable(abs) ~= 1 then
		vim.notify("codemap: file not found: " .. file, vim.log.levels.WARN)
		return
	end

	-- Find a non-compass window
	local wins = vim.api.nvim_list_wins()
	local target_win = nil
	for _, w in ipairs(wins) do
		if w ~= compass_win then
			local buf = vim.api.nvim_win_get_buf(w)
			if vim.bo[buf].buftype == "" then
				target_win = w
				break
			end
		end
	end
	if not target_win then return end

	vim.api.nvim_set_current_win(target_win)
	vim.cmd("edit " .. vim.fn.fnameescape(abs))
	vim.api.nvim_win_set_cursor(target_win, { sym.range.start.line + 1, sym.range.start.column })
	vim.cmd("normal! zz")
end

--- Recenter the compass on the focused caller/callee (make it the new center)
local function recenter()
	local item = flat_list[focus_idx]
	if not item or (item.kind ~= "caller" and item.kind ~= "callee") then return end

	local sym = item.sym
	local graph_data = graph_cache
	if not graph_data then return end

	center_sym = sym
	callers, callees = get_neighbors(graph_data, sym.id)
	build_flat_list()

	-- Focus first navigable item
	focus_idx = 1
	for i, it in ipairs(flat_list) do
		if it.kind == "caller" or it.kind == "callee" then
			focus_idx = i
			break
		end
	end
	render()
end

--- Update compass for current cursor position
---@param buf number
local function update_for_cursor(buf)
	if not compass_win or not vim.api.nvim_win_is_valid(compass_win) then return end
	if previewing then return end

	local file = vim.api.nvim_buf_get_name(buf)
	if not file or file == "" then return end

	local graph_data = get_graph(file)
	if not graph_data then return end

	-- Get relative path
	local rel = file
	if graph_root then
		local prefix = graph_root .. "/"
		if file:sub(1, #prefix) == prefix then
			rel = file:sub(#prefix + 1)
		end
	end

	-- Find the window displaying this buffer (not the compass window)
	local src_win = nil
	for _, w in ipairs(vim.api.nvim_list_wins()) do
		if w ~= compass_win and vim.api.nvim_win_get_buf(w) == buf then
			src_win = w
			break
		end
	end
	if not src_win then return end

	local cursor = vim.api.nvim_win_get_cursor(src_win)
	local line = cursor[1] - 1

	local sym = find_symbol_at(graph_data, rel, line)
	if not sym then
		-- Clear compass
		if center_sym then
			center_sym = nil
			callers = {}
			callees = {}
			flat_list = {}
			focus_idx = 1
			render()
		end
		return
	end

	-- Only update if symbol changed
	if center_sym and center_sym.id == sym.id then return end

	center_sym = sym
	callers, callees = get_neighbors(graph_data, sym.id)
	build_flat_list()

	-- Focus first navigable item
	focus_idx = 1
	for i, item in ipairs(flat_list) do
		if item.kind == "caller" or item.kind == "callee" then
			focus_idx = i
			break
		end
	end

	render()
end

--- Set up keymaps
local function setup_keymaps()
	local buf = compass_buf
	local opts = { buffer = buf, nowait = true, silent = true }

	vim.keymap.set("n", "j", function() set_focus(focus_idx + 1) end, opts)
	vim.keymap.set("n", "k", function() set_focus(focus_idx - 1) end, opts)
	vim.keymap.set("n", "gg", function() set_focus(1) end, opts)
	vim.keymap.set("n", "G", function() set_focus(#flat_list) end, opts)
	vim.keymap.set("n", "<C-d>", function() set_focus(focus_idx + 8) end, opts)
	vim.keymap.set("n", "<C-u>", function() set_focus(focus_idx - 8) end, opts)

	-- Enter / Tab: jump to symbol in source
	vim.keymap.set("n", "<CR>", jump_to_symbol, opts)
	vim.keymap.set("n", "<Tab>", jump_to_symbol, opts)
	vim.keymap.set("n", "o", jump_to_symbol, opts)

	-- r: recenter compass on focused symbol (drill into its callers/callees)
	vim.keymap.set("n", "r", recenter, opts)

	-- Backspace: go back (re-sync with source cursor)
	vim.keymap.set("n", "<BS>", function()
		if source_buf and vim.api.nvim_buf_is_valid(source_buf) then
			update_for_cursor(source_buf)
		end
	end, opts)

	-- q: close
	vim.keymap.set("n", "q", M.close, opts)

	-- p: preview (scroll source but stay in compass)
	vim.keymap.set("n", "p", function()
		local item = flat_list[focus_idx]
		if not item or (item.kind ~= "caller" and item.kind ~= "callee") then return end
		local sym = item.sym
		local abs
		if graph_root then
			abs = graph_root .. "/" .. sym.file
		else
			abs = vim.fn.fnamemodify(sym.file, ":p")
		end
		if vim.fn.filereadable(abs) ~= 1 then return end

		-- Guard: prevent BufEnter/CursorMoved from clearing compass during preview
		previewing = true
		local wins = vim.api.nvim_list_wins()
		for _, w in ipairs(wins) do
			if w ~= compass_win then
				local wbuf = vim.api.nvim_win_get_buf(w)
				if vim.bo[wbuf].buftype == "" then
					vim.api.nvim_win_call(w, function()
						vim.cmd("edit " .. vim.fn.fnameescape(abs))
						vim.api.nvim_win_set_cursor(0, { sym.range.start.line + 1, sym.range.start.column })
						vim.cmd("normal! zz")
					end)
					source_buf = vim.api.nvim_win_get_buf(w)
					source_file = abs
					break
				end
			end
		end
		previewing = false
	end, opts)

	-- /: search
	vim.keymap.set("n", "/", function()
		vim.ui.input({ prompt = "symbol: " }, function(input)
			if not input or input == "" then return end
			last_search = input:lower()
			for i = focus_idx, #flat_list do
				if flat_list[i].sym and flat_list[i].sym.name:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			for i = 1, focus_idx - 1 do
				if flat_list[i].sym and flat_list[i].sym.name:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
		end)
	end, opts)

	vim.keymap.set("n", "n", function()
		if not last_search then return end
		for i = focus_idx + 1, #flat_list do
			if flat_list[i].sym and flat_list[i].sym.name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
		for i = 1, focus_idx do
			if flat_list[i].sym and flat_list[i].sym.name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
	end, opts)

	vim.keymap.set("n", "N", function()
		if not last_search then return end
		for i = focus_idx - 1, 1, -1 do
			if flat_list[i].sym and flat_list[i].sym.name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
		for i = #flat_list, focus_idx, -1 do
			if flat_list[i].sym and flat_list[i].sym.name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
	end, opts)
end

--- Set up autocmds
local function setup_autocmds()
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
	end
	autocmd_group = vim.api.nvim_create_augroup("codemap_compass", { clear = true })

	-- Follow cursor in source
	vim.api.nvim_create_autocmd("CursorMoved", {
		group = autocmd_group,
		callback = function(ev)
			if ev.buf == compass_buf then return end
			if vim.bo[ev.buf].buftype ~= "" then return end
			source_buf = ev.buf
			source_file = vim.api.nvim_buf_get_name(ev.buf)
			update_for_cursor(ev.buf)
		end,
	})

	-- Follow buffer switches
	vim.api.nvim_create_autocmd("BufEnter", {
		group = autocmd_group,
		callback = function(ev)
			if not compass_win or not vim.api.nvim_win_is_valid(compass_win) then return end
			if ev.buf == compass_buf then return end
			if vim.bo[ev.buf].buftype ~= "" then return end
			source_buf = ev.buf
			source_file = vim.api.nvim_buf_get_name(ev.buf)
			-- Invalidate graph cache on project switch (different git root)
			update_for_cursor(ev.buf)
		end,
	})

	-- Cleanup on close
	vim.api.nvim_create_autocmd("WinClosed", {
		group = autocmd_group,
		callback = function(ev)
			if tonumber(ev.match) == compass_win then
				compass_buf = nil
				compass_win = nil
				source_buf = nil
				source_file = nil
				vim.api.nvim_del_augroup_by_id(autocmd_group)
				autocmd_group = nil
			end
		end,
	})
end

function M.is_open()
	return compass_win ~= nil and vim.api.nvim_win_is_valid(compass_win)
end

function M.toggle()
	if M.is_open() then
		M.close()
	else
		M.open()
	end
end

function M.open()
	if compass_win and vim.api.nvim_win_is_valid(compass_win) then
		vim.api.nvim_win_close(compass_win, true)
	end

	source_buf = vim.api.nvim_get_current_buf()
	source_file = vim.api.nvim_buf_get_name(source_buf)

	if not source_file or source_file == "" then
		vim.notify("codemap compass: no file", vim.log.levels.WARN)
		return
	end

	-- Build graph (may take a moment on first call)
	vim.notify("codemap: building call graph…", vim.log.levels.INFO)
	local graph_data = get_graph(source_file)
	if not graph_data then
		vim.notify("codemap compass: failed to build call graph", vim.log.levels.ERROR)
		return
	end

	-- Create buffer
	compass_buf = vim.api.nvim_create_buf(false, true)
	vim.bo[compass_buf].buftype = "nofile"
	vim.bo[compass_buf].bufhidden = "wipe"
	vim.bo[compass_buf].swapfile = false
	vim.bo[compass_buf].filetype = "codemap_compass"

	-- Open as a right-side split
	local width = get_config().compass_width or 40
	vim.cmd("botright " .. width .. "vsplit")
	compass_win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(compass_win, compass_buf)

	-- Window options
	vim.wo[compass_win].number = false
	vim.wo[compass_win].relativenumber = false
	vim.wo[compass_win].signcolumn = "no"
	vim.wo[compass_win].winfixwidth = true
	vim.wo[compass_win].cursorline = false
	vim.wo[compass_win].wrap = false
	vim.wo[compass_win].foldcolumn = "0"
	vim.wo[compass_win].fillchars = "eob: "
	vim.wo[compass_win].statusline = " compass"
	vim.wo[compass_win].winhighlight = "Normal:NormalFloat"

	setup_keymaps()
	setup_autocmds()

	-- Initial update
	update_for_cursor(source_buf)

	-- Return focus to source
	vim.cmd("wincmd p")
end

function M.close()
	if compass_win and vim.api.nvim_win_is_valid(compass_win) then
		vim.api.nvim_win_close(compass_win, true)
	end
	compass_win = nil
	compass_buf = nil
	source_buf = nil
	source_file = nil
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
		autocmd_group = nil
	end
end

--- Invalidate the graph cache (e.g., after file changes)
function M.invalidate()
	graph_cache = nil
	graph_root = nil
end

return M
