import supportsHyperlinksLib from 'supports-hyperlinks'

// Additional terminals that support OSC 8 hyperlinks but aren't detected by supports-hyperlinks.
// Checked against both TERM_PROGRAM and LC_TERMINAL (the latter is preserved inside tmux).
export const ADDITIONAL_HYPERLINK_TERMINALS = [
  'ghostty',
  'Ghostty',
  'Hyper',
  'kitty',
  'alacritty',
  'Alacritty',
  'iTerm.app',
  'iTerm2',
  // macOS Terminal.app (Sequoia+): OSC 8 works; older builds ignore it safely.
  'Apple_Terminal',
  'WezTerm',
  'vscode', // VS Code integrated terminal (xterm.js also has its own handler)
  'WarpTerminal',
]

type EnvLike = Record<string, string | undefined>

type SupportsHyperlinksOptions = {
  env?: EnvLike
  stdoutSupported?: boolean
}

/**
 * Returns whether stdout supports OSC 8 hyperlinks.
 * Extends the supports-hyperlinks library with additional terminal detection.
 * @param options Optional overrides for testing (env, stdoutSupported)
 */
export function supportsHyperlinks(
  options?: SupportsHyperlinksOptions,
): boolean {
  const env = options?.env ?? process.env

  // Explicit override (smoke tests set FORCE_HYPERLINK=0).
  if (env['FORCE_HYPERLINK'] === '0' || env['FORCE_HYPERLINK'] === 'false') {
    return false
  }
  if (env['FORCE_HYPERLINK'] === '1' || env['FORCE_HYPERLINK'] === 'true') {
    return true
  }

  const stdoutSupported =
    options?.stdoutSupported ?? supportsHyperlinksLib.stdout
  if (stdoutSupported) {
    return true
  }

  // Check for additional terminals not detected by supports-hyperlinks
  const termProgram = env['TERM_PROGRAM']
  if (termProgram && ADDITIONAL_HYPERLINK_TERMINALS.includes(termProgram)) {
    return true
  }

  // LC_TERMINAL is set by some terminals (e.g. iTerm2) and preserved inside tmux,
  // where TERM_PROGRAM is overwritten to 'tmux'.
  const lcTerminal = env['LC_TERMINAL']
  if (lcTerminal && ADDITIONAL_HYPERLINK_TERMINALS.includes(lcTerminal)) {
    return true
  }

  // Kitty sets TERM=xterm-kitty; WezTerm often TERM=wezterm
  const term = env['TERM']
  if (term?.includes('kitty') || term?.includes('wezterm') || term?.includes('ghostty')) {
    return true
  }

  // COLORTERM=truecolor is common on modern terminals that also do OSC 8.
  // Prefer emitting links; unsupported terminals ignore OSC 8.
  if (env['COLORTERM'] === 'truecolor' || env['COLORTERM'] === '24bit') {
    return true
  }

  return false
}
