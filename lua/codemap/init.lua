local M = {}

M.config = {
	bin = "codemap",
	width = 40,
}

function M.setup(opts)
	M.config = vim.tbl_deep_extend("force", M.config, opts or {})

	vim.api.nvim_create_user_command("Codemap", function(cmd)
		require("codemap.outline").toggle(cmd.args ~= "" and cmd.args or nil)
	end, { nargs = "?", desc = "Toggle codemap fisheye outline" })

	vim.api.nvim_create_user_command("CodemapOpen", function(cmd)
		require("codemap.outline").open(cmd.args ~= "" and cmd.args or nil)
	end, { nargs = "?", desc = "Open codemap fisheye outline" })

	vim.api.nvim_create_user_command("CodemapClose", function()
		require("codemap.outline").close()
	end, { desc = "Close codemap outline" })

	-- Default keymap
	vim.keymap.set("n", "<leader>o", function()
		require("codemap.outline").toggle()
	end, { desc = "Toggle codemap outline" })
end

return M
