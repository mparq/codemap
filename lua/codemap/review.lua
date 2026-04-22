local M = {}

-- State
local review_buf = nil
local review_win = nil
local autocmd_group = nil
local updating = false
local last_search = nil ---@type string|nil

-- Review data
local ref_spec = nil ---@type string|nil -- e.g. "HEAD~10..HEAD"
local ref1 = nil ---@type string|nil
local ref2 = nil ---@type string|nil
local path_filter = nil ---@type string|nil
local impacts = {} ---@type table[] -- sorted by significance desc
local flat_list = {} ---@type table[] -- display items
local focus_idx = 1

-- Review state (marks)
local marks = {} ---@type table<string, "reviewed"|"flagged"|nil> -- symbol id -> state
local notes = {} ---@type table<string, string> -- symbol id -> note text
local questions = {} ---@type string[] -- free-form questions

-- Change kind display
local CHANGE_ICONS = {
	added = "+",
	removed = "✗",
	renamed = "→",
	moved = "↦",
	signature_changed = "σ",
	body_changed = "~",
}

local CHANGE_HL = {
	added = "DiffAdd",
	removed = "DiffDelete",
	renamed = "DiffChange",
	moved = "DiffChange",
	signature_changed = "DiffChange",
	body_changed = "DiffText",
}

-- Kind icons (same as outline/compass)
local KIND_ICONS = {
	["function"] = "󰊕",
	method = "󰊕",
	variable = "󰀫",
	class = "󰠱",
	interface = "󰜰",
	type = "󰊄",
	enum = "󰕘",
	property = "󰜢",
	namespace = "󰅩",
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

--- Short path for display: last two components (dir/file)
---@param path string
---@return string
local function short_file(path)
	return path:match("[^/]+/[^/]+$") or path:match("[^/]+$") or path
end

--- Parse ref spec: "HEAD~3..HEAD", "HEAD~3", "abc123..def456", etc.
---@param spec string
---@return string, string, string|nil -- ref1, ref2, path_filter
local function parse_refs(spec)
	-- Split on " -- " for path filter
	local refs_part, path_part = spec:match("^(.-)%s+%-%-%s+(.+)$")
	if not refs_part then
		refs_part = spec
	end

	-- Split on ".."
	local r1, r2 = refs_part:match("^(.+)%.%.(.+)$")
	if not r1 then
		-- Single ref: compare against working tree
		r1 = refs_part
		r2 = nil -- will use uncommitted
	end

	return r1, r2 or "HEAD", path_part
end

--- Run the diff | impact pipeline
---@param r1 string
---@param r2 string
---@param path string|nil
---@return table|nil -- impact JSON
local function run_pipeline(r1, r2, path)
	local cfg = get_config()

	-- Build diff command
	local diff_cmd = { cfg.bin, "diff" }
	if r1 then
		table.insert(diff_cmd, r1 .. ".." .. r2)
	end
	if path then
		table.insert(diff_cmd, "--")
		table.insert(diff_cmd, path)
	end

	local diff_result = vim.system(diff_cmd, { text = true }):wait()
	if diff_result.code ~= 0 then
		vim.notify("codemap diff failed: " .. (diff_result.stderr or ""), vim.log.levels.ERROR)
		return nil
	end

	-- Pipe into impact
	local impact_result = vim.system(
		{ cfg.bin, "impact", "--format=json" },
		{ text = true, stdin = diff_result.stdout }
	):wait()
	if impact_result.code ~= 0 then
		vim.notify("codemap impact failed: " .. (impact_result.stderr or ""), vim.log.levels.ERROR)
		return nil
	end

	local ok, parsed = pcall(vim.json.decode, impact_result.stdout)
	if not ok then
		vim.notify("codemap: failed to parse impact JSON", vim.log.levels.ERROR)
		return nil
	end

	return parsed
end

--- Build flat display list from impacts, grouped by file
local function build_flat_list()
	flat_list = {}

	-- Group by file, preserving significance order within each group
	-- But keep overall significance order for which file appears first
	local seen_files = {}
	local file_order = {}
	local by_file = {}

	for _, imp in ipairs(impacts) do
		if not seen_files[imp.file] then
			seen_files[imp.file] = true
			table.insert(file_order, imp.file)
			by_file[imp.file] = {}
		end
		table.insert(by_file[imp.file], imp)
	end

	for _, file in ipairs(file_order) do
		-- Insert file header
		table.insert(flat_list, { _kind = "file_header", file = file })
		for _, imp in ipairs(by_file[file]) do
			table.insert(flat_list, imp)
		end
	end
end

--- Get the mark indicator for a symbol
---@param id string
---@return string, string -- indicator, hl group
local function mark_indicator(id)
	local m = marks[id]
	if m == "reviewed" then
		return "✓", "DiagnosticOk"
	elseif m == "flagged" then
		return "!", "DiagnosticError"
	else
		return " ", "Normal"
	end
end

--- Render the review buffer
local function render()
	if not review_buf or not vim.api.nvim_buf_is_valid(review_buf) then return end
	if updating then return end
	updating = true

	local lines = {}
	local highlights = {} ---@type {line: number, col_start: number, col_end: number, hl: string}[]
	local width = get_config().width

	-- Header
	local reviewed_count = 0
	for _, m in pairs(marks) do
		if m == "reviewed" then reviewed_count = reviewed_count + 1 end
	end
	local header = " review: " .. (ref_spec or "?")
	table.insert(lines, header)
	local progress = string.format(" %d/%d reviewed", reviewed_count, #impacts)
	local progress_line = string.rep(" ", math.max(0, width - #progress - 1)) .. progress
	table.insert(lines, progress_line)
	table.insert(lines, string.rep("─", width))
	table.insert(highlights, { line = 0, col_start = 0, col_end = -1, hl = "Title" })
	table.insert(highlights, { line = 1, col_start = 0, col_end = -1, hl = "Comment" })
	table.insert(highlights, { line = 2, col_start = 0, col_end = -1, hl = "WinSeparator" })

	local header_offset = 3

	if #flat_list == 0 then
		table.insert(lines, "  (no changes)")
		table.insert(highlights, { line = header_offset, col_start = 0, col_end = -1, hl = "Comment" })
	end

	-- Track which flat_list index maps to which rendered line
	local idx_to_line = {}

	for i, item in ipairs(flat_list) do
		local line_idx = #lines -- 0-indexed line we're about to add

		-- File header
		if item._kind == "file_header" then
			-- Blank line before (except first)
			if #lines > header_offset then
				table.insert(lines, "")
			end
			line_idx = #lines
			local file_hdr = " " .. short_file(item.file)
			-- Count symbols in this file
			local count = 0
			for j = i + 1, #flat_list do
				if flat_list[j]._kind == "file_header" then break end
				count = count + 1
			end
			local count_str = "  " .. count
			local pad = width - vim.api.nvim_strwidth(file_hdr) - #count_str
			if pad > 0 then
				file_hdr = file_hdr .. string.rep(" ", pad) .. count_str
			end
			file_hdr = truncate(file_hdr, width - 1)
			table.insert(lines, file_hdr)
			table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "Directory" })
			idx_to_line[i] = line_idx
			goto continue
		end

		local imp = item
		local is_focused = (i == focus_idx)
		local marker = is_focused and "▸" or " "
		line_idx = #lines

		-- Mark indicator
		local mark_char, mark_hl = mark_indicator(imp.id)

		-- Change icon
		local change_icon = CHANGE_ICONS[imp.change] or "?"
		local change_hl = CHANGE_HL[imp.change] or "Normal"

		-- Significance (2 digits)
		local sig = string.format("%.0f", imp.significance * 100)
		if #sig < 2 then sig = " " .. sig end

		-- Flags
		local flag_str = ""
		if imp.flags and #imp.flags > 0 then
			local short_flags = {}
			for _, f in ipairs(imp.flags) do
				if f == "body_changed_no_tests" then
					table.insert(short_flags, "no-test")
				elseif f == "unchanged_caller_of_renamed_fn" then
					table.insert(short_flags, "stale-caller")
				elseif f == "deleted_symbol_with_live_refs" then
					table.insert(short_flags, "dead-ref")
				elseif f == "orphan_addition" then
					table.insert(short_flags, "orphan")
				else
					table.insert(short_flags, f)
				end
			end
			flag_str = " [" .. table.concat(short_flags, ",") .. "]"
		end

		-- Stale callers count
		local stale_str = ""
		if imp.callers then
			local stale = 0
			for _, c in ipairs(imp.callers) do
				if not c.updated then stale = stale + 1 end
			end
			if stale > 0 then
				stale_str = " ⚠" .. stale
			end
		end

		local line = marker .. mark_char .. " " .. sig .. " " .. change_icon .. " " .. imp.name .. stale_str .. flag_str

		line = truncate(line, width - 1)
		table.insert(lines, line)
		idx_to_line[i] = line_idx

		-- Highlights
		if is_focused then
			table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "CursorLine" })
		end

		-- Mark highlight
		local mark_pos = #marker
		table.insert(highlights, { line = line_idx, col_start = mark_pos, col_end = mark_pos + #mark_char, hl = mark_hl })

		-- Change icon highlight
		local change_pos = line:find(change_icon, 1, true)
		if change_pos then
			table.insert(highlights, { line = line_idx, col_start = change_pos - 1, col_end = change_pos - 1 + #change_icon, hl = change_hl })
		end

		-- Name highlight
		local name_pos = line:find(imp.name, 1, true)
		if name_pos then
			table.insert(highlights, { line = line_idx, col_start = name_pos - 1, col_end = name_pos - 1 + #imp.name, hl = "Function" })
		end

		-- Flag highlight
		if flag_str ~= "" then
			local flag_pos = line:find(flag_str, 1, true)
			if flag_pos then
				table.insert(highlights, { line = line_idx, col_start = flag_pos - 1, col_end = flag_pos - 1 + #flag_str, hl = "DiagnosticWarn" })
			end
		end

		-- Stale caller warning
		if stale_str ~= "" then
			local stale_pos = line:find(stale_str, 1, true)
			if stale_pos then
				table.insert(highlights, { line = line_idx, col_start = stale_pos - 1, col_end = stale_pos - 1 + #stale_str, hl = "DiagnosticError" })
			end
		end

		-- Expanded detail: show callers/stale info when focused
		if is_focused and imp.callers and #imp.callers > 0 then
			for _, caller in ipairs(imp.callers) do
				local status = caller.updated and "  ✓ " or "  ⚠ "
				local caller_line = "   " .. status .. caller.name .. "  " .. short_file(caller.file)
				caller_line = truncate(caller_line, width - 1)
				table.insert(lines, caller_line)
				local cl_idx = #lines - 1
				local cl_hl = caller.updated and "DiagnosticOk" or "DiagnosticError"
				table.insert(highlights, { line = cl_idx, col_start = 0, col_end = -1, hl = "Comment" })
				local status_pos = caller_line:find(status, 1, true)
				if status_pos then
					table.insert(highlights, { line = cl_idx, col_start = status_pos - 1, col_end = status_pos - 1 + #status, hl = cl_hl })
				end
			end
		end

		-- Show note if present
		if is_focused and notes[imp.id] then
			local note_line = "   📝 " .. notes[imp.id]
			note_line = truncate(note_line, width - 1)
			table.insert(lines, note_line)
			table.insert(highlights, { line = #lines - 1, col_start = 0, col_end = -1, hl = "String" })
		end

		::continue::
	end

	vim.bo[review_buf].modifiable = true
	vim.api.nvim_buf_set_lines(review_buf, 0, -1, false, lines)
	vim.bo[review_buf].modifiable = false

	-- Apply highlights
	local ns = vim.api.nvim_create_namespace("codemap_review")
	vim.api.nvim_buf_clear_namespace(review_buf, ns, 0, -1)
	for _, hl in ipairs(highlights) do
		if hl.line < #lines then
			vim.api.nvim_buf_add_highlight(review_buf, ns, hl.hl, hl.line, hl.col_start, hl.col_end)
		end
	end

	-- Position cursor using idx_to_line mapping
	if review_win and vim.api.nvim_win_is_valid(review_win) then
		local target = (idx_to_line[focus_idx] or 0) + 1 -- 0-indexed to 1-indexed
		if target > #lines then target = #lines end
		if target < 1 then target = 1 end
		vim.api.nvim_win_set_cursor(review_win, { target, 0 })
		vim.api.nvim_win_call(review_win, function()
			vim.cmd("normal! zz")
		end)
	end

	updating = false
end

-- Forward declaration (defined below set_focus)
local preview_symbol

--- Move focus (skips file headers)
local function set_focus(idx)
	if #flat_list == 0 then return end

	local direction = idx > focus_idx and 1 or -1
	-- Skip file headers
	local attempts = 0
	while idx >= 1 and idx <= #flat_list and attempts < #flat_list do
		if not flat_list[idx]._kind then break end -- found a non-header item
		idx = idx + direction
		attempts = attempts + 1
	end
	if idx < 1 then idx = 1 end
	if idx > #flat_list then idx = #flat_list end
	-- Don't land on a header
	if flat_list[idx]._kind then return end
	if idx == focus_idx then return end
	focus_idx = idx
	render()
	-- Auto-preview: scroll source to the focused symbol
	preview_symbol()
end

--- Jump source window to the focused symbol
local function jump_to_symbol()
	local imp = flat_list[focus_idx]
	if not imp then return end

	local file = imp.file
	local abs = vim.fn.fnamemodify(file, ":p")
	if vim.fn.filereadable(abs) ~= 1 then
		vim.notify("codemap: file not found: " .. file, vim.log.levels.WARN)
		return
	end

	-- Find a non-review window
	local wins = vim.api.nvim_list_wins()
	local target_win = nil
	for _, w in ipairs(wins) do
		if w ~= review_win then
			local buf = vim.api.nvim_win_get_buf(w)
			if vim.bo[buf].buftype == "" or vim.bo[buf].filetype == "codemap_compass" then
				if vim.bo[buf].buftype == "" then
					target_win = w
					break
				end
			end
		end
	end
	-- Fallback: any non-review window
	if not target_win then
		for _, w in ipairs(wins) do
			if w ~= review_win then
				target_win = w
				break
			end
		end
	end
	if not target_win then return end

	vim.api.nvim_set_current_win(target_win)
	vim.cmd("edit " .. vim.fn.fnameescape(abs))
	local line = find_symbol_line(imp, vim.api.nvim_win_get_buf(target_win))
	vim.api.nvim_win_set_cursor(target_win, { line, 0 })
	vim.cmd("normal! zz")
end

--- Preview: scroll source to symbol but keep focus in review
--- Find the line for a symbol: use range from impact data, fall back to text search
---@param imp table
---@param buf number
---@return number 1-indexed line
local function find_symbol_line(imp, buf)
	-- Prefer range from impact JSON
	if imp.range and imp.range.start then
		return imp.range.start.line + 1 -- 0-indexed to 1-indexed
	end

	-- Fallback: search for the symbol name in definition-like context
	local buf_lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
	local escaped = vim.pesc(imp.name)
	for i, l in ipairs(buf_lines) do
		if l:find(imp.name, 1, true) then
			if l:match("function%s+" .. escaped)
				or l:match("class%s+" .. escaped)
				or l:match("const%s+" .. escaped)
				or l:match("interface%s+" .. escaped)
				or l:match("type%s+" .. escaped)
				or l:match(escaped .. "%s*%(")
				or l:match(escaped .. "%s*=") then
				return i
			end
		end
	end
	-- Last resort: first occurrence
	for i, l in ipairs(buf_lines) do
		if l:find(imp.name, 1, true) then return i end
	end
	return 1
end

preview_symbol = function()
	local imp = flat_list[focus_idx]
	if not imp then return end

	local file = imp.file
	local abs = vim.fn.fnamemodify(file, ":p")
	if vim.fn.filereadable(abs) ~= 1 then return end

	local wins = vim.api.nvim_list_wins()
	for _, w in ipairs(wins) do
		if w ~= review_win then
			local buf = vim.api.nvim_win_get_buf(w)
			if vim.bo[buf].buftype == "" then
				vim.api.nvim_win_call(w, function()
					vim.cmd("edit " .. vim.fn.fnameescape(abs))
					local target = find_symbol_line(imp, vim.api.nvim_get_current_buf())
					vim.api.nvim_win_set_cursor(0, { target, 0 })
					vim.cmd("normal! zz")
				end)
				return
			end
		end
	end
end

--- Toggle mark on focused symbol
---@param mark_type "reviewed"|"flagged"
local function toggle_mark(mark_type)
	local imp = flat_list[focus_idx]
	if not imp then return end

	if marks[imp.id] == mark_type then
		marks[imp.id] = nil
	else
		marks[imp.id] = mark_type
	end
	render()
end

--- Add a note to the focused symbol
local function add_note()
	local imp = flat_list[focus_idx]
	if not imp then return end

	local existing = notes[imp.id] or ""
	vim.ui.input({ prompt = "note: ", default = existing }, function(input)
		if input == nil then return end -- cancelled
		if input == "" then
			notes[imp.id] = nil
		else
			notes[imp.id] = input
		end
		render()
	end)
end

--- Add a free-form question
local function add_question()
	vim.ui.input({ prompt = "question: " }, function(input)
		if not input or input == "" then return end
		table.insert(questions, input)
		vim.notify("codemap: question added", vim.log.levels.INFO)
	end)
end

--- Generate the review markdown state file
---@return string
local function generate_review_md()
	local lines = {}
	table.insert(lines, "# review: " .. (ref_spec or "?"))
	table.insert(lines, "")

	-- Reviewed
	local reviewed = {}
	for _, imp in ipairs(impacts) do
		if marks[imp.id] == "reviewed" then
			local entry = "- " .. imp.name .. " (" .. imp.change .. ", " .. short_file(imp.file) .. ")"
			if notes[imp.id] then
				entry = entry .. " — " .. notes[imp.id]
			end
			table.insert(reviewed, entry)
		end
	end
	if #reviewed > 0 then
		table.insert(lines, "## reviewed")
		for _, r in ipairs(reviewed) do
			table.insert(lines, r)
		end
		table.insert(lines, "")
	end

	-- Flagged
	local flagged = {}
	for _, imp in ipairs(impacts) do
		if marks[imp.id] == "flagged" then
			local entry = "- " .. imp.name .. " (" .. imp.change .. ", " .. short_file(imp.file) .. ")"
			if notes[imp.id] then
				entry = entry .. " — " .. notes[imp.id]
			end
			-- Include stale callers
			if imp.callers then
				for _, c in ipairs(imp.callers) do
					if not c.updated then
						entry = entry .. "\n  - stale: " .. c.name .. " (" .. short_file(c.file) .. ")"
					end
				end
			end
			table.insert(flagged, entry)
		end
	end
	if #flagged > 0 then
		table.insert(lines, "## flagged")
		for _, f in ipairs(flagged) do
			table.insert(lines, f)
		end
		table.insert(lines, "")
	end

	-- Questions
	if #questions > 0 then
		table.insert(lines, "## questions")
		for _, q in ipairs(questions) do
			table.insert(lines, "- " .. q)
		end
		table.insert(lines, "")
	end

	-- Notes (symbols with notes that aren't reviewed or flagged)
	local other_notes = {}
	for _, imp in ipairs(impacts) do
		if notes[imp.id] and not marks[imp.id] then
			table.insert(other_notes, "- " .. imp.name .. ": " .. notes[imp.id])
		end
	end
	if #other_notes > 0 then
		table.insert(lines, "## notes")
		for _, n in ipairs(other_notes) do
			table.insert(lines, n)
		end
		table.insert(lines, "")
	end

	return table.concat(lines, "\n")
end

--- Save review state to .codemap/review/
local function save_state()
	local cwd = vim.fn.getcwd()
	local review_dir = cwd .. "/.codemap/review"
	vim.fn.mkdir(review_dir, "p")

	-- Generate filename from ref spec
	local filename = (ref_spec or "review"):gsub("[/%.%s]", "-"):gsub("%-+", "-")
	local filepath = review_dir .. "/" .. filename .. ".md"

	local content = generate_review_md()
	local f = io.open(filepath, "w")
	if f then
		f:write(content)
		f:close()
		vim.notify("codemap: saved to " .. filepath, vim.log.levels.INFO)
	else
		vim.notify("codemap: failed to write " .. filepath, vim.log.levels.ERROR)
	end
end

--- Set up keymaps
local function setup_keymaps()
	local buf = review_buf
	local opts = { buffer = buf, nowait = true, silent = true }

	-- Navigation
	vim.keymap.set("n", "j", function() set_focus(focus_idx + 1) end, opts)
	vim.keymap.set("n", "k", function() set_focus(focus_idx - 1) end, opts)
	vim.keymap.set("n", "gg", function() set_focus(1) end, opts)
	vim.keymap.set("n", "G", function() set_focus(#flat_list) end, opts)
	vim.keymap.set("n", "<C-d>", function() set_focus(focus_idx + 10) end, opts)
	vim.keymap.set("n", "<C-u>", function() set_focus(focus_idx - 10) end, opts)

	-- Jump to symbol (move focus to source)
	vim.keymap.set("n", "<CR>", function()
		jump_to_symbol()
	end, opts)

	-- Preview (scroll source, stay in review)
	vim.keymap.set("n", "p", preview_symbol, opts)
	vim.keymap.set("n", "<Tab>", preview_symbol, opts)

	-- Mark reviewed
	vim.keymap.set("n", "m", function() toggle_mark("reviewed") end, opts)

	-- Flag
	vim.keymap.set("n", "f", function() toggle_mark("flagged") end, opts)

	-- Note
	vim.keymap.set("n", "n", add_note, opts)

	-- Question
	vim.keymap.set("n", "?", add_question, opts)

	-- Save review state
	vim.keymap.set("n", "s", save_state, opts)

	-- Close
	vim.keymap.set("n", "q", M.close, opts)

	-- Search
	vim.keymap.set("n", "/", function()
		vim.ui.input({ prompt = "symbol: " }, function(input)
			if not input or input == "" then return end
			last_search = input:lower()
			for i = focus_idx, #flat_list do
				if not flat_list[i]._kind and flat_list[i].name:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			for i = 1, focus_idx - 1 do
				if not flat_list[i]._kind and flat_list[i].name:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			vim.notify("codemap: no match for '" .. input .. "'", vim.log.levels.INFO)
		end)
	end, opts)

	-- Export to clipboard
	vim.keymap.set("n", "y", function()
		local content = generate_review_md()
		vim.fn.setreg("+", content)
		vim.notify("codemap: review copied to clipboard", vim.log.levels.INFO)
	end, opts)
end

--- Set up autocmds
local function setup_autocmds()
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
	end
	autocmd_group = vim.api.nvim_create_augroup("codemap_review", { clear = true })

	vim.api.nvim_create_autocmd("WinClosed", {
		group = autocmd_group,
		callback = function(ev)
			if tonumber(ev.match) == review_win then
				review_buf = nil
				review_win = nil
				vim.api.nvim_del_augroup_by_id(autocmd_group)
				autocmd_group = nil
			end
		end,
	})
end

function M.is_open()
	return review_win ~= nil and vim.api.nvim_win_is_valid(review_win)
end

--- Open review for a ref spec
---@param spec string e.g. "HEAD~3..HEAD", "HEAD~3..HEAD -- src/"
function M.open(spec)
	-- Close existing
	if review_win and vim.api.nvim_win_is_valid(review_win) then
		vim.api.nvim_win_close(review_win, true)
	end

	-- Close outline if open — review replaces it
	local ok_outline, outline = pcall(require, "codemap.outline")
	if ok_outline and outline.is_open() then
		outline.close()
	end

	if not spec or spec == "" then
		-- No args: diff uncommitted changes against HEAD
		ref_spec = "uncommitted"
		ref1 = nil
		ref2 = nil
		path_filter = nil
	else
		ref_spec = spec
		ref1, ref2, path_filter = parse_refs(spec)
	end

	local display_ref = ref1 and (ref1 .. ".." .. ref2) or "uncommitted"
	vim.notify("codemap: analyzing " .. display_ref .. "…", vim.log.levels.INFO)

	-- Run pipeline
	local result = run_pipeline(ref1, ref2, path_filter)
	if not result then return end

	impacts = result.impacts or {}
	-- Sort by significance descending
	table.sort(impacts, function(a, b)
		return (a.significance or 0) > (b.significance or 0)
	end)
	marks = {}
	notes = {}
	questions = {}
	build_flat_list()
	-- Set initial focus to first non-header item
	focus_idx = 1
	for i, item in ipairs(flat_list) do
		if not item._kind then
			focus_idx = i
			break
		end
	end

	-- Create buffer
	review_buf = vim.api.nvim_create_buf(false, true)
	vim.bo[review_buf].buftype = "nofile"
	vim.bo[review_buf].bufhidden = "wipe"
	vim.bo[review_buf].swapfile = false
	vim.bo[review_buf].filetype = "codemap_review"

	-- Open in left split
	local width = get_config().width
	vim.cmd("topleft " .. width .. "vsplit")
	review_win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(review_win, review_buf)

	-- Window options
	vim.wo[review_win].number = false
	vim.wo[review_win].relativenumber = false
	vim.wo[review_win].signcolumn = "no"
	vim.wo[review_win].winfixwidth = true
	vim.wo[review_win].cursorline = false
	vim.wo[review_win].wrap = false
	vim.wo[review_win].foldcolumn = "0"
	vim.wo[review_win].fillchars = "eob: "
	vim.wo[review_win].statusline = " review"
	vim.wo[review_win].winhighlight = "Normal:NormalFloat"

	setup_keymaps()
	setup_autocmds()
	render()

	-- Preview the first change
	if #flat_list > 0 then
		preview_symbol()
	end

	vim.notify(
		string.format("codemap: %d symbol changes, sorted by significance", #impacts),
		vim.log.levels.INFO
	)
end

function M.close()
	-- Prompt to save if there are marks
	local has_marks = false
	for _ in pairs(marks) do has_marks = true; break end
	if has_marks and not vim.g.codemap_review_no_save_prompt then
		-- Auto-save silently
		save_state()
	end

	if review_win and vim.api.nvim_win_is_valid(review_win) then
		vim.api.nvim_win_close(review_win, true)
	end
	review_win = nil
	review_buf = nil
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
		autocmd_group = nil
	end
end

function M.toggle(spec)
	if M.is_open() then
		M.close()
	else
		M.open(spec)
	end
end

return M
