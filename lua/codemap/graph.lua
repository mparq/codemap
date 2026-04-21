local M = {}

---@class GraphNode
---@field id string
---@field file string
---@field short string -- display path
---@field fan_in number
---@field fan_out number
---@field score number -- fan_in + fan_out
---@field imports string[] -- files this imports
---@field importers string[] -- files that import this

-- State
local graph_buf = nil
local graph_win = nil
local root_dir = nil
local nodes = {} ---@type GraphNode[]
local node_by_file = {} ---@type table<string, GraphNode>
local flat_list = {} ---@type {node: GraphNode, kind: "file"|"import"|"importer"|"section", text: string}[]
local expanded = {} ---@type table<string, boolean> -- file -> expanded
local focus_idx = 1
local autocmd_group = nil
local updating = false
local last_search = nil ---@type string|nil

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
	-- Binary search-ish: walk characters until we exceed width
	local chars = vim.fn.split(str, "\\zs")
	local result = {}
	local w = 0
	for _, c in ipairs(chars) do
		local cw = vim.api.nvim_strwidth(c)
		if w + cw + 1 > max_width then -- +1 for the …
			break
		end
		table.insert(result, c)
		w = w + cw
	end
	return table.concat(result) .. "…"
end

--- Shorten a file path relative to root
---@param file string
---@param root string
---@return string
local function short_path(file, root)
	-- Normalize: resolve relative paths
	local abs_root = vim.fn.fnamemodify(root, ":p"):gsub("/$", "")
	local abs_file = vim.fn.fnamemodify(file, ":p")
	if abs_file:sub(1, #abs_root) == abs_root then
		return abs_file:sub(#abs_root + 2)
	end
	return file
end

--- Run codemap graph and parse
---@param root string
---@return table raw graph JSON
local function run_graph(root)
	local cfg = get_config()
	local result = vim.system({ cfg.bin, "graph", root, "--kind=import" }, { text = true }):wait()
	if result.code ~= 0 then
		vim.notify("codemap graph failed: " .. (result.stderr or ""), vim.log.levels.ERROR)
		return { nodes = {}, edges = {} }
	end
	local ok, parsed = pcall(vim.json.decode, result.stdout)
	if not ok then
		vim.notify("codemap: failed to parse graph JSON", vim.log.levels.ERROR)
		return { nodes = {}, edges = {} }
	end
	return parsed
end

--- Build the node list from raw graph data
---@param raw table
---@param root string
local function build_nodes(raw, root)
	nodes = {}
	node_by_file = {}

	-- Index module nodes by file
	local file_set = {} ---@type table<string, boolean>
	for _, n in ipairs(raw.nodes) do
		if n.kind == "module" then
			file_set[n.file] = true
		end
	end

	-- Build edge counts
	local imports_map = {} ---@type table<string, string[]>
	local importers_map = {} ---@type table<string, string[]>

	for _, e in ipairs(raw.edges) do
		if not imports_map[e.src_file] then imports_map[e.src_file] = {} end
		table.insert(imports_map[e.src_file], e.dst_file)

		if not importers_map[e.dst_file] then importers_map[e.dst_file] = {} end
		table.insert(importers_map[e.dst_file], e.src_file)
	end

	-- Build node objects for every file that has at least one edge
	local all_files = {}
	for f in pairs(file_set) do
		all_files[f] = true
	end
	for f in pairs(imports_map) do all_files[f] = true end
	for f in pairs(importers_map) do all_files[f] = true end

	for f in pairs(all_files) do
		local imp = imports_map[f] or {}
		local impr = importers_map[f] or {}
		local node = {
			id = f,
			file = f,
			short = short_path(f, root),
			fan_in = #impr,
			fan_out = #imp,
			score = #impr + #imp,
			imports = imp,
			importers = impr,
		}
		table.insert(nodes, node)
		node_by_file[f] = node
	end

	-- Sort by score descending (most connected first)
	table.sort(nodes, function(a, b)
		if a.score ~= b.score then return a.score > b.score end
		return a.short < b.short
	end)
end

--- Build the flat display list from nodes + expansion state
local function build_flat_list()
	flat_list = {}

	for _, node in ipairs(nodes) do
		table.insert(flat_list, { node = node, kind = "file", text = "" })

		if expanded[node.file] then
			-- Importers section (who depends on this)
			if #node.importers > 0 then
				table.insert(flat_list, { node = node, kind = "section", text = "  imported by:" })
				local sorted_importers = vim.deepcopy(node.importers)
				table.sort(sorted_importers, function(a, b)
					return short_path(a, root_dir) < short_path(b, root_dir)
				end)
				for _, f in ipairs(sorted_importers) do
					table.insert(flat_list, { node = node, kind = "importer", text = f })
				end
			end

			-- Imports section (what this depends on)
			if #node.imports > 0 then
				table.insert(flat_list, { node = node, kind = "section", text = "  imports:" })
				local sorted_imports = vim.deepcopy(node.imports)
				table.sort(sorted_imports, function(a, b)
					return short_path(a, root_dir) < short_path(b, root_dir)
				end)
				for _, f in ipairs(sorted_imports) do
					table.insert(flat_list, { node = node, kind = "import", text = f })
				end
			end
		end
	end
end

--- Render the graph buffer
local function render()
	if not graph_buf or not vim.api.nvim_buf_is_valid(graph_buf) then return end
	if updating then return end
	updating = true

	local lines = {}
	local highlights = {} ---@type {line: number, col_start: number, col_end: number, hl: string}[]
	local width = get_config().graph_width or 60

	-- Header
	local header = " " .. (root_dir and short_path(root_dir, vim.fn.getcwd()) or "project")
	local count = " " .. #nodes .. " modules"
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

	for i, item in ipairs(flat_list) do
		local is_focused = (i == focus_idx)
		local marker = is_focused and "▸" or " "
		local line_idx = i - 1 + header_offset
		local line

		if item.kind == "file" then
			local node = item.node
			local arrow = expanded[node.file] and "▾ " or "▸ "
			local fan = string.format(" (%d↓ %d↑)", node.fan_out, node.fan_in)
			line = marker .. arrow .. node.short .. fan

			-- Highlight
			if is_focused then
				table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "CursorLine" })
			end
			-- Fan counts
			local fan_pos = line:find(" %(")
			if fan_pos then
				table.insert(highlights, { line = line_idx, col_start = fan_pos - 1, col_end = #line, hl = "Comment" })
			end
			-- Color high-connectivity files
			if node.fan_in >= 10 then
				local name_start = line:find(node.short, 1, true)
				if name_start then
					table.insert(highlights, { line = line_idx, col_start = name_start - 1, col_end = name_start - 1 + #node.short, hl = "Type" })
				end
			elseif node.fan_out >= 10 then
				local name_start = line:find(node.short, 1, true)
				if name_start then
					table.insert(highlights, { line = line_idx, col_start = name_start - 1, col_end = name_start - 1 + #node.short, hl = "Function" })
				end
			end

		elseif item.kind == "section" then
			line = marker .. item.text
			table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "Comment" })
			if is_focused then
				table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "CursorLine" })
			end

		elseif item.kind == "import" or item.kind == "importer" then
			local short = short_path(item.text, root_dir)
			local prefix = item.kind == "importer" and "    ← " or "    → "
			line = marker .. prefix .. short
			if is_focused then
				table.insert(highlights, { line = line_idx, col_start = 0, col_end = -1, hl = "CursorLine" })
			else
				table.insert(highlights, { line = line_idx, col_start = 0, col_end = #marker + #prefix, hl = "Comment" })
			end
		end

		-- Truncate (unicode-safe)
		line = truncate(line, width - 1)

		table.insert(lines, line)
	end

	vim.bo[graph_buf].modifiable = true
	vim.api.nvim_buf_set_lines(graph_buf, 0, -1, false, lines)
	vim.bo[graph_buf].modifiable = false

	-- Apply highlights
	local ns = vim.api.nvim_create_namespace("codemap_graph")
	vim.api.nvim_buf_clear_namespace(graph_buf, ns, 0, -1)
	for _, hl in ipairs(highlights) do
		vim.api.nvim_buf_add_highlight(graph_buf, ns, hl.hl, hl.line, hl.col_start, hl.col_end)
	end

	-- Position cursor
	if graph_win and vim.api.nvim_win_is_valid(graph_win) then
		local target_line = focus_idx + header_offset
		if target_line > #lines then target_line = #lines end
		if target_line < 1 then target_line = 1 end
		vim.api.nvim_win_set_cursor(graph_win, { target_line, 0 })
		vim.api.nvim_win_call(graph_win, function()
			vim.cmd("normal! zz")
		end)
	end

	updating = false
end

--- Move focus
local function set_focus(idx)
	if idx < 1 then idx = 1 end
	if idx > #flat_list then idx = #flat_list end
	if idx == focus_idx then return end
	focus_idx = idx
	render()
end

--- Toggle expansion of the focused file node
local function toggle_expand()
	local item = flat_list[focus_idx]
	if not item then return end

	-- Find the parent file node
	local file = item.node.file
	if item.kind == "file" then
		expanded[file] = not expanded[file]
	end

	build_flat_list()
	-- Keep focus on the same file
	for i, it in ipairs(flat_list) do
		if it.node.file == file and it.kind == "file" then
			focus_idx = i
			break
		end
	end
	render()
end

--- Get the file path for the focused item
---@return string|nil
local function focused_file()
	local item = flat_list[focus_idx]
	if not item then return nil end

	if item.kind == "file" then
		return item.node.file
	elseif item.kind == "import" or item.kind == "importer" then
		return item.text
	end
	return nil
end

--- Open a file in the source window and trigger outline
local function open_file()
	local file = focused_file()
	if not file then return end

	-- Resolve to absolute path
	local abs = vim.fn.fnamemodify(file, ":p")
	if vim.fn.filereadable(abs) ~= 1 then
		vim.notify("codemap: file not found: " .. file, vim.log.levels.WARN)
		return
	end

	-- Find a non-graph window to open in
	local wins = vim.api.nvim_list_wins()
	local target_win = nil
	for _, w in ipairs(wins) do
		if w ~= graph_win then
			local buf = vim.api.nvim_win_get_buf(w)
			if vim.bo[buf].buftype == "" or vim.bo[buf].buftype == "nofile" then
				target_win = w
				break
			end
		end
	end

	if not target_win then return end

	vim.api.nvim_set_current_win(target_win)
	vim.cmd("edit " .. vim.fn.fnameescape(abs))
end

--- Jump to an import/importer in the graph (focus its file node)
local function jump_to_node()
	local item = flat_list[focus_idx]
	if not item then return end

	local target_file = nil
	if item.kind == "import" or item.kind == "importer" then
		target_file = item.text
	elseif item.kind == "file" then
		-- Toggle expand instead
		toggle_expand()
		return
	end

	if not target_file then return end

	-- Find the file node
	for i, it in ipairs(flat_list) do
		if it.kind == "file" and it.node.file == target_file then
			set_focus(i)
			return
		end
	end
end

--- Set up keymaps
local function setup_keymaps()
	local buf = graph_buf
	local opts = { buffer = buf, nowait = true, silent = true }

	vim.keymap.set("n", "j", function() set_focus(focus_idx + 1) end, opts)
	vim.keymap.set("n", "k", function() set_focus(focus_idx - 1) end, opts)
	vim.keymap.set("n", "gg", function() set_focus(1) end, opts)
	vim.keymap.set("n", "G", function() set_focus(#flat_list) end, opts)
	vim.keymap.set("n", "<C-d>", function() set_focus(focus_idx + 15) end, opts)
	vim.keymap.set("n", "<C-u>", function() set_focus(focus_idx - 15) end, opts)

	vim.keymap.set("n", "q", M.close, opts)

	-- Enter on file: toggle expand. Enter on import/importer: open file.
	vim.keymap.set("n", "<CR>", function()
		local item = flat_list[focus_idx]
		if not item then return end
		if item.kind == "file" then
			toggle_expand()
		else
			open_file()
		end
	end, opts)

	-- o: open file in source window (any item type)
	vim.keymap.set("n", "o", open_file, opts)

	-- l: expand, h: collapse
	vim.keymap.set("n", "l", function()
		local item = flat_list[focus_idx]
		if item and item.kind == "file" and not expanded[item.node.file] then
			toggle_expand()
		end
	end, opts)

	vim.keymap.set("n", "h", function()
		local item = flat_list[focus_idx]
		if not item then return end
		if item.kind == "file" and expanded[item.node.file] then
			toggle_expand()
		elseif item.kind ~= "file" then
			-- Jump to parent file node
			local file = item.node.file
			for i, it in ipairs(flat_list) do
				if it.kind == "file" and it.node.file == file then
					set_focus(i)
					break
				end
			end
		end
	end, opts)

	-- g: jump to the file node for an import/importer
	vim.keymap.set("n", "g", jump_to_node, opts)

	-- Tab: toggle to source
	vim.keymap.set("n", "<Tab>", function()
		vim.cmd("wincmd p")
	end, opts)

	-- /: search files
	vim.keymap.set("n", "/", function()
		vim.ui.input({ prompt = "file: " }, function(input)
			if not input or input == "" then return end
			last_search = input:lower()
			for i = focus_idx, #flat_list do
				if flat_list[i].kind == "file" and flat_list[i].node.short:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			for i = 1, focus_idx - 1 do
				if flat_list[i].kind == "file" and flat_list[i].node.short:lower():find(last_search, 1, true) then
					set_focus(i)
					return
				end
			end
			vim.notify("codemap: no match for '" .. input .. "'", vim.log.levels.INFO)
		end)
	end, opts)

	vim.keymap.set("n", "n", function()
		if not last_search then return end
		for i = focus_idx + 1, #flat_list do
			if flat_list[i].kind == "file" and flat_list[i].node.short:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
		for i = 1, focus_idx do
			if flat_list[i].kind == "file" and flat_list[i].node.short:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
	end, opts)

	vim.keymap.set("n", "N", function()
		if not last_search then return end
		for i = focus_idx - 1, 1, -1 do
			if flat_list[i].kind == "file" and flat_list[i].node.short:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
		for i = #flat_list, focus_idx, -1 do
			if flat_list[i].kind == "file" and flat_list[i].node.short:lower():find(last_search, 1, true) then
				set_focus(i)
				return
			end
		end
	end, opts)

	-- x: expand all / collapse all toggle
	vim.keymap.set("n", "x", function()
		local any_expanded = false
		for _ in pairs(expanded) do
			any_expanded = true
			break
		end
		if any_expanded then
			expanded = {}
		else
			for _, node in ipairs(nodes) do
				expanded[node.file] = true
			end
		end
		local current_file = flat_list[focus_idx] and flat_list[focus_idx].node.file
		build_flat_list()
		-- Restore focus
		if current_file then
			for i, it in ipairs(flat_list) do
				if it.kind == "file" and it.node.file == current_file then
					focus_idx = i
					break
				end
			end
		end
		render()
	end, opts)
end

--- Set up autocmds
local function setup_autocmds()
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
	end
	autocmd_group = vim.api.nvim_create_augroup("codemap_graph", { clear = true })

	vim.api.nvim_create_autocmd("WinClosed", {
		group = autocmd_group,
		callback = function(ev)
			if tonumber(ev.match) == graph_win then
				graph_buf = nil
				graph_win = nil
				root_dir = nil
				vim.api.nvim_del_augroup_by_id(autocmd_group)
				autocmd_group = nil
			end
		end,
	})
end

function M.is_open()
	return graph_win ~= nil and vim.api.nvim_win_is_valid(graph_win)
end

function M.toggle(root)
	if M.is_open() then
		M.close()
	else
		M.open(root)
	end
end

function M.open(root)
	root = root or vim.fn.getcwd()
	root = vim.fn.fnamemodify(root, ":p"):gsub("/$", "")
	root_dir = root

	-- Close existing
	if graph_win and vim.api.nvim_win_is_valid(graph_win) then
		vim.api.nvim_win_close(graph_win, true)
	end

	-- Also close outline if open — graph replaces it
	local outline = require("codemap.outline")
	if outline.is_open() then
		outline.close()
	end

	vim.notify("codemap: building import graph…", vim.log.levels.INFO)

	-- Run graph (this can take a second on large repos)
	local raw = run_graph(root)
	if #raw.edges == 0 then
		vim.notify("codemap: no import edges found", vim.log.levels.INFO)
		return
	end

	build_nodes(raw, root)
	expanded = {}
	focus_idx = 1
	build_flat_list()

	-- Create buffer
	graph_buf = vim.api.nvim_create_buf(false, true)
	vim.bo[graph_buf].buftype = "nofile"
	vim.bo[graph_buf].bufhidden = "wipe"
	vim.bo[graph_buf].swapfile = false
	vim.bo[graph_buf].filetype = "codemap_graph"

	-- Open in left split
	local width = get_config().graph_width or 60
	vim.cmd("topleft " .. width .. "vsplit")
	graph_win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(graph_win, graph_buf)

	-- Window options
	vim.wo[graph_win].number = false
	vim.wo[graph_win].relativenumber = false
	vim.wo[graph_win].signcolumn = "no"
	vim.wo[graph_win].winfixwidth = true
	vim.wo[graph_win].cursorline = false
	vim.wo[graph_win].wrap = false
	vim.wo[graph_win].foldcolumn = "0"
	vim.wo[graph_win].fillchars = "eob: "
	vim.wo[graph_win].statusline = " codemap graph"
	vim.wo[graph_win].winhighlight = "Normal:NormalFloat"

	setup_keymaps()
	setup_autocmds()
	render()

	vim.cmd("wincmd p")
end

function M.close()
	if graph_win and vim.api.nvim_win_is_valid(graph_win) then
		vim.api.nvim_win_close(graph_win, true)
	end
	graph_win = nil
	graph_buf = nil
	root_dir = nil
	if autocmd_group then
		vim.api.nvim_del_augroup_by_id(autocmd_group)
		autocmd_group = nil
	end
end

return M
