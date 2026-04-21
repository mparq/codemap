local M = {}

---@class CodemapSymbol
---@field id string
---@field name string
---@field kind string
---@field file string
---@field range {start: {line: number, column: number}, end_: {line: number, column: number}}
---@field parent_id? string
---@field signature? string
---@field docstring? string
---@field exported boolean

-- State
local outline_buf = nil
local outline_win = nil
local source_buf = nil
local source_file = nil
local symbols = {} ---@type CodemapSymbol[]
local flat_list = {} ---@type CodemapSymbol[] -- display-order symbols
local focus_idx = 1 -- 1-indexed into flat_list (offset by header)
local autocmd_group = nil
local updating = false -- guard against re-entrant renders
local last_search = nil ---@type string|nil

-- Kind icons (nerd font)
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
}

-- Kind highlights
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
}

local function get_config()
	return require("codemap").config
end

--- Run codemap outline and parse JSON
---@param file string
---@return CodemapSymbol[]
local function run_outline(file)
	local cfg = get_config()
	local result = vim.system({ cfg.bin, "outline", file }, { text = true }):wait()
	if result.code ~= 0 then
		vim.notify("codemap outline failed: " .. (result.stderr or ""), vim.log.levels.ERROR)
		return {}
	end
	local ok, parsed = pcall(vim.json.decode, result.stdout)
	if not ok then
		vim.notify("codemap: failed to parse JSON", vim.log.levels.ERROR)
		return {}
	end
	return parsed
end

--- Build flat display list: top-level symbols, each followed by their children
---@param syms CodemapSymbol[]
---@return CodemapSymbol[]
local function build_flat_list(syms)
	local top = {}
	local children_of = {} ---@type table<string, CodemapSymbol[]>

	for _, s in ipairs(syms) do
		if s.parent_id then
			if not children_of[s.parent_id] then
				children_of[s.parent_id] = {}
			end
			table.insert(children_of[s.parent_id], s)
		else
			table.insert(top, s)
		end
	end

	table.sort(top, function(a, b)
		return a.range.start.line < b.range.start.line
	end)

	local result = {}
	for _, s in ipairs(top) do
		table.insert(result, s)
		local kids = children_of[s.id]
		if kids then
			table.sort(kids, function(a, b)
				return a.range.start.line < b.range.start.line
			end)
			for _, kid in ipairs(kids) do
				table.insert(result, kid)
			end
		end
	end
	return result
end

--- Collapse a multiline string to a single line
---@param sig string|nil
---@return string|nil
local function one_line(sig)
	if not sig then return nil end
	return sig:gsub("\n", " "):gsub("%s+", " ")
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

--- Short filename for header
---@param path string
---@return string
local function short_path(path)
	local cwd = vim.fn.getcwd()
	if path:sub(1, #cwd) == cwd then
		return path:sub(#cwd + 2)
	end
	return vim.fn.fnamemodify(path, ":~")
end

--- Render the outline buffer with fisheye effect
local function render()
	if not outline_buf or not vim.api.nvim_buf_is_valid(outline_buf) then
		return
	end
	if updating then return end
	updating = true

	local lines = {}
	local highlights = {} ---@type {line: number, col_start: number, col_end: number, hl: string}[]
	local width = get_config().width

	-- Header
	local path = short_path(source_file or "")
	local count = " " .. #flat_list
	local header = " " .. path
	-- Fit count at the right edge
	local pad = width - #header - #count
	if pad > 0 then
		header = header .. string.rep(" ", pad) .. count
	end
	header = truncate(header, width - 1)
	table.insert(lines, header)
	table.insert(lines, string.rep("─", width))
	table.insert(highlights, { line = 0, col_start = 0, col_end = -1, hl = "Title" })
	table.insert(highlights, { line = 1, col_start = 0, col_end = -1, hl = "WinSeparator" })

	local header_offset = 2

	for i, sym in ipairs(flat_list) do
		local is_focused = (i == focus_idx)
		local dist = math.abs(i - focus_idx)
		local indent = sym.parent_id and "  " or ""
		local icon = KIND_ICONS[sym.kind] or "·"
		local export_mark = (not sym.parent_id and sym.exported) and "● " or "  "

		-- Focus marker
		local marker = is_focused and "▸" or " "

		local line
		if is_focused then
			local sig = one_line(sym.signature)
			sig = sig and (" " .. sig) or ""
			local ln = tostring(sym.range.start.line + 1)
			local kind_label = " [" .. sym.kind .. "]"
			line = marker .. indent .. export_mark .. icon .. " " .. sym.name .. sig .. kind_label .. " :" .. ln
		elseif dist <= 2 then
			local sig = ""
			if sym.signature and dist <= 1 then
				sig = " " .. one_line(sym.signature)
			end
			line = marker .. indent .. export_mark .. icon .. " " .. sym.name .. sig
		elseif dist <= 6 then
			line = marker .. indent .. export_mark .. icon .. " " .. sym.name
		else
			line = marker .. indent .. "     " .. sym.name
		end

		-- Truncate (unicode-safe)
		line = truncate(line, width - 1)

		table.insert(lines, line)

		-- Highlights
		local line_idx = i - 1 + header_offset
		local hl = KIND_HL[sym.kind] or "Normal"
		if is_focused then
			table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "CursorLine" })
			-- Highlight line number
			local ln_pos = line:find(":%d+$")
			if ln_pos then
				table.insert(highlights, { line = line_idx, col_start = ln_pos - 1, col_end = #line, hl = "LineNr" })
			end
		elseif dist > 6 then
			table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "Comment" })
		else
			local name_start = line:find(sym.name, 1, true)
			if name_start then
				table.insert(highlights, {
					line = line_idx,
					col_start = name_start - 1,
					col_end = name_start - 1 + #sym.name,
					hl = hl,
				})
			end
		end
	end

	vim.bo[outline_buf].modifiable = true
	vim.api.nvim_buf_set_lines(outline_buf, 0, -1, false, lines)
	vim.bo[outline_buf].modifiable = false

	-- Apply highlights
	local ns = vim.api.nvim_create_namespace("codemap_outline")
	vim.api.nvim_buf_clear_namespace(outline_buf, ns, 0, -1)
	for _, hl in ipairs(highlights) do
		vim.api.nvim_buf_add_highlight(outline_buf, ns, hl.hl, hl.line, hl.col_start, hl.col_end)
	end

	-- Position cursor and scroll to keep it visible
	if outline_win and vim.api.nvim_win_is_valid(outline_win) then
		local target_line = focus_idx + header_offset
		if target_line > #lines then target_line = #lines end
		vim.api.nvim_win_set_cursor(outline_win, { target_line, 0 })
		-- Ensure the window scrolls to show the cursor
		vim.api.nvim_win_call(outline_win, function()
			vim.cmd("normal! zz")
		end)
	end

	updating = false
end

--- Find which symbol the cursor is on in the source buffer
---@param line number 0-indexed line
---@return number? index into flat_list
local function find_symbol_at_line(line)
	local best_idx = nil
	local best_line = -1

	for i, sym in ipairs(flat_list) do
		local start_line = sym.range.start.line
		local end_line = sym.range["end"].line
		if line >= start_line and line <= end_line and start_line > best_line then
			best_idx = i
			best_line = start_line
		end
	end
	return best_idx
end

--- Move focus and re-render
local function set_focus(idx)
	if idx < 1 then idx = 1 end
	if idx > #flat_list then idx = #flat_list end
	if idx == focus_idx then return end
	focus_idx = idx
	render()
end

--- Jump source buffer to the focused symbol
local function jump_to_symbol()
	local sym = flat_list[focus_idx]
	if not sym or not source_buf then return end

	local wins = vim.api.nvim_list_wins()
	local target_win = nil
	for _, w in ipairs(wins) do
		if vim.api.nvim_win_get_buf(w) == source_buf and w ~= outline_win then
			target_win = w
			break
		end
	end

	if target_win then
		vim.api.nvim_set_current_win(target_win)
		vim.api.nvim_win_set_cursor(target_win, { sym.range.start.line + 1, sym.range.start.column })
		vim.cmd("normal! zz")
	end
end

--- Set up keymaps on the outline buffer
local function setup_keymaps()
	local buf = outline_buf
	local opts = { buffer = buf, nowait = true, silent = true }

	vim.keymap.set("n", "j", function() set_focus(focus_idx + 1) end, opts)
	vim.keymap.set("n", "k", function() set_focus(focus_idx - 1) end, opts)

	vim.keymap.set("n", "<CR>", jump_to_symbol, opts)
	vim.keymap.set("n", "q", M.close, opts)

	vim.keymap.set("n", "gg", function() set_focus(1) end, opts)
	vim.keymap.set("n", "G", function() set_focus(#flat_list) end, opts)

	-- Half-page jumps
	vim.keymap.set("n", "<C-d>", function() set_focus(focus_idx + 10) end, opts)
	vim.keymap.set("n", "<C-u>", function() set_focus(focus_idx - 10) end, opts)

	-- Open and jump (stays in source)
	vim.keymap.set("n", "o", function()
		jump_to_symbol()
	end, opts)

	-- Preview: scroll source but keep focus in outline
	vim.keymap.set("n", "p", function()
		local sym = flat_list[focus_idx]
		if not sym or not source_buf then return end
		local wins = vim.api.nvim_list_wins()
		for _, w in ipairs(wins) do
			if vim.api.nvim_win_get_buf(w) == source_buf and w ~= outline_win then
				vim.api.nvim_win_set_cursor(w, { sym.range.start.line + 1, sym.range.start.column })
				break
			end
		end
	end, opts)

	-- Tab: toggle focus between outline and source
	vim.keymap.set("n", "<Tab>", function()
		vim.cmd("wincmd p")
	end, opts)

	-- /: search symbols
	vim.keymap.set("n", "/", function()
		vim.ui.input({ prompt = "symbol: " }, function(input)
			if not input or input == "" then return end
			last_search = input:lower()
			-- Find first match from current position
			for i = focus_idx, #flat_list do
				if flat_list[i].name:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			-- Wrap around
			for i = 1, focus_idx - 1 do
				if flat_list[i].name:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			vim.notify("codemap: no match for '" .. input .. "'", vim.log.levels.INFO)
		end)
	end, opts)

	-- n/N: next/prev match
	vim.keymap.set("n", "n", function()
		if not last_search then return end
		for i = focus_idx + 1, #flat_list do
			if flat_list[i].name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
		-- Wrap
		for i = 1, focus_idx do
			if flat_list[i].name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
	end, opts)

	vim.keymap.set("n", "N", function()
		if not last_search then return end
		for i = focus_idx - 1, 1, -1 do
			if flat_list[i].name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
		-- Wrap
		for i = #flat_list, focus_idx, -1 do
			if flat_list[i].name:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
	end, opts)
end

--- Load outline for a given buffer
---@param buf number
local function load_for_buffer(buf)
	local file = vim.api.nvim_buf_get_name(buf)
	if not file or file == "" then return end
	-- Skip non-file buffers
	if vim.bo[buf].buftype ~= "" then return end

	source_buf = buf
	source_file = file
	symbols = run_outline(file)
	if #symbols == 0 then return end

	flat_list = build_flat_list(symbols)
	focus_idx = 1

	-- Find initial focus
	local wins = vim.api.nvim_list_wins()
	for _, w in ipairs(wins) do
		if vim.api.nvim_win_get_buf(w) == buf and w ~= outline_win then
			local cursor = vim.api.nvim_win_get_cursor(w)
			local idx = find_symbol_at_line(cursor[1] - 1)
			if idx then focus_idx = idx end
			break
		end
	end

	render()
end

--- Set up autocmds for cursor following and buffer switching
local function setup_autocmds()
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
	end
	autocmd_group = vim.api.nvim_create_augroup("codemap_outline", { clear = true })

	-- Cursor follow in source
	vim.api.nvim_create_autocmd("CursorMoved", {
		group = autocmd_group,
		callback = function(ev)
			if ev.buf ~= source_buf then return end
			if not outline_win or not vim.api.nvim_win_is_valid(outline_win) then return end
			local cursor = vim.api.nvim_win_get_cursor(0)
			local idx = find_symbol_at_line(cursor[1] - 1)
			if idx then set_focus(idx) end
		end,
	})

	-- Follow buffer switches
	vim.api.nvim_create_autocmd("BufEnter", {
		group = autocmd_group,
		callback = function(ev)
			if not outline_win or not vim.api.nvim_win_is_valid(outline_win) then return end
			-- Ignore entering the outline buffer itself
			if ev.buf == outline_buf then return end
			-- Ignore non-file buffers
			if vim.bo[ev.buf].buftype ~= "" then return end
			local file = vim.api.nvim_buf_get_name(ev.buf)
			if file == source_file then return end
			if not file or file == "" then return end
			load_for_buffer(ev.buf)
		end,
	})

	-- Clean up when outline window closes
	vim.api.nvim_create_autocmd("WinClosed", {
		group = autocmd_group,
		callback = function(ev)
			if tonumber(ev.match) == outline_win then
				outline_buf = nil
				outline_win = nil
				source_buf = nil
				source_file = nil
				vim.api.nvim_del_augroup_by_id(autocmd_group)
				autocmd_group = nil
			end
		end,
	})
end

function M.is_open()
	return outline_win ~= nil and vim.api.nvim_win_is_valid(outline_win)
end

function M.toggle(file)
	if M.is_open() then
		M.close()
	else
		M.open(file)
	end
end

function M.open(file)
	if not file then
		source_buf = vim.api.nvim_get_current_buf()
		file = vim.api.nvim_buf_get_name(source_buf)
	else
		source_buf = vim.api.nvim_get_current_buf()
	end

	if not file or file == "" then
		vim.notify("codemap: no file to outline", vim.log.levels.WARN)
		return
	end

	-- Close existing
	if outline_win and vim.api.nvim_win_is_valid(outline_win) then
		vim.api.nvim_win_close(outline_win, true)
	end

	source_file = file
	symbols = run_outline(file)
	if #symbols == 0 then
		vim.notify("codemap: no symbols found", vim.log.levels.INFO)
		return
	end

	flat_list = build_flat_list(symbols)
	focus_idx = 1

	-- Initial focus from cursor
	local cursor = vim.api.nvim_win_get_cursor(0)
	local idx = find_symbol_at_line(cursor[1] - 1)
	if idx then focus_idx = idx end

	-- Create buffer
	outline_buf = vim.api.nvim_create_buf(false, true)
	vim.bo[outline_buf].buftype = "nofile"
	vim.bo[outline_buf].bufhidden = "wipe"
	vim.bo[outline_buf].swapfile = false
	vim.bo[outline_buf].filetype = "codemap"

	-- Open in left split
	local width = get_config().width
	vim.cmd("topleft " .. width .. "vsplit")
	outline_win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(outline_win, outline_buf)

	-- Window options
	vim.wo[outline_win].number = false
	vim.wo[outline_win].relativenumber = false
	vim.wo[outline_win].signcolumn = "no"
	vim.wo[outline_win].winfixwidth = true
	vim.wo[outline_win].cursorline = false -- we handle highlighting ourselves
	vim.wo[outline_win].wrap = false
	vim.wo[outline_win].foldcolumn = "0"
	vim.wo[outline_win].fillchars = "eob: "
	vim.wo[outline_win].statusline = " codemap"
	vim.wo[outline_win].winhighlight = "Normal:NormalFloat"

	setup_keymaps()
	setup_autocmds()
	render()

	-- Return focus to source window
	vim.cmd("wincmd p")
end

function M.close()
	if outline_win and vim.api.nvim_win_is_valid(outline_win) then
		vim.api.nvim_win_close(outline_win, true)
	end
	outline_win = nil
	outline_buf = nil
	source_buf = nil
	source_file = nil
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
		autocmd_group = nil
	end
end

return M
