#!/bin/zsh
# Open the installed router's dashboard from Finder.
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if command -v dscodex >/dev/null; then
  exec dscodex ui
fi
exec node "${0:A:h}/src/cli.mjs" ui
