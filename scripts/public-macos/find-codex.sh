find_codex() {
  local candidate
  if [[ -n "${MAILASTER_CODEX:-}" ]]; then
    [[ "$MAILASTER_CODEX" = /* && -x "$MAILASTER_CODEX" && -f "$MAILASTER_CODEX" ]] || return 1
    printf '%s\n' "$MAILASTER_CODEX"
    return
  fi
  for candidate in /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex /Applications/Codex.app/Contents/Resources/codex /Applications/Codex.app/Contents/Resources/codex-cli/bin/codex "$HOME/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" "$HOME/Applications/Codex.app/Contents/Resources/codex" "$(command -v codex || true)"; do
    if [[ "$candidate" = /* && -f "$candidate" && -x "$candidate" ]]; then printf '%s\n' "$candidate"; return; fi
  done
  return 1
}
