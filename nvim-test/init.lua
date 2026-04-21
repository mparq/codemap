-- Minimal test config for codemap plugin
vim.opt.rtp:prepend("/Users/mparq/code/my/codemap")

vim.opt.number = true
vim.opt.relativenumber = true
vim.opt.termguicolors = true
vim.opt.signcolumn = "yes"

-- Load the plugin
require("codemap").setup()
