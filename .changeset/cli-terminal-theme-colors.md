---
"@sealant/mend": minor
---

The dashboard and review screen now draw in your terminal's own theme instead of Ayu Mirage. They
send no fixed RGB color: backgrounds and text are the terminal's default background and foreground,
every hue is one of its sixteen ANSI palette slots, and quiet text is drawn dim. Light, dark,
transparent and custom-palette terminals (Ghostty, iTerm2, Kitty, Alacritty, Solarized, Gruvbox,
Catppuccin and the rest) all show the TUI in their own colors. Dialogs still hide the panes under
them, the selected row shows a blue gutter and a bold name, and diff lines read by their green `+`
and red `−` signs.

`mend completions zsh` and `mend completions bash` now complete `acp`, `boat`, `dotfiles`, `node`,
`move`, `takeover` and `import`.
