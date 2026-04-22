local M = {}

M.config = {
	bin = "codemap",
	width = 40,
	graph_width = 60,
	compass_width = 40,
}

function M.setup(opts)
	M.config = vim.tbl_deep_extend("force", M.config, opts or {})

	-- Outline commands
	vim.api.nvim_create_user_command("Codemap", function(cmd)
		require("codemap.outline").toggle(cmd.args ~= "" and cmd.args or nil)
	end, { nargs = "?", desc = "Toggle codemap fisheye outline" })

	vim.api.nvim_create_user_command("CodemapOpen", function(cmd)
		require("codemap.outline").open(cmd.args ~= "" and cmd.args or nil)
	end, { nargs = "?", desc = "Open codemap fisheye outline" })

	vim.api.nvim_create_user_command("CodemapClose", function()
		require("codemap.outline").close()
	end, { desc = "Close codemap outline" })

	-- Graph commands
	vim.api.nvim_create_user_command("CodemapGraph", function(cmd)
		require("codemap.graph").toggle(cmd.args ~= "" and cmd.args or nil)
	end, { nargs = "?", complete = "dir", desc = "Toggle codemap import graph" })

	vim.api.nvim_create_user_command("CodemapGraphClose", function()
		require("codemap.graph").close()
	end, { desc = "Close codemap graph" })

	-- Review commands
	vim.api.nvim_create_user_command("CodemapReview", function(cmd)
		require("codemap.review").toggle(cmd.args ~= "" and cmd.args or nil)
	end, { nargs = "*", desc = "Toggle codemap review for a ref range" })

	vim.api.nvim_create_user_command("CodemapReviewClose", function()
		require("codemap.review").close()
	end, { desc = "Close codemap review" })

	-- Compass commands
	vim.api.nvim_create_user_command("CodemapCompass", function()
		require("codemap.compass").toggle()
	end, { desc = "Toggle codemap neighborhood compass" })

	vim.api.nvim_create_user_command("CodemapCompassClose", function()
		require("codemap.compass").close()
	end, { desc = "Close codemap compass" })

	-- Default keymaps
	vim.keymap.set("n", "<leader>o", function()
		require("codemap.outline").toggle()
	end, { desc = "Toggle codemap outline" })

	vim.keymap.set("n", "<leader>O", function()
		require("codemap.graph").toggle()
	end, { desc = "Toggle codemap graph" })

	vim.keymap.set("n", "<leader>c", function()
		require("codemap.compass").toggle()
	end, { desc = "Toggle codemap compass" })

	vim.keymap.set("n", "<leader>r", function()
		vim.ui.input({ prompt = "review refs: ", default = "HEAD~5..HEAD" }, function(input)
			if input and input ~= "" then
				require("codemap.review").open(input)
			end
		end)
	end, { desc = "Open codemap review" })

	-- Pre-warm the call graph in the background so compass opens instantly
	vim.defer_fn(function()
		require("codemap.compass").warm()
	end, 100)

	-- Re-warm when switching to a file in a different project
	vim.api.nvim_create_autocmd("BufEnter", {
		callback = function(ev)
			if vim.bo[ev.buf].buftype ~= "" then return end
			local file = vim.api.nvim_buf_get_name(ev.buf)
			if file and file ~= "" then
				require("codemap.compass").warm(file)
			end
		end,
	})
end

return M
