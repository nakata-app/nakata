# Nakata for VS Code

Run **Nakata: Ask about this workspace** from the Command Palette. The extension
starts the locally installed `nakata` executable without a shell, streams
diagnostics to the Nakata output channel, and treats every non-zero verification
exit as a failed run.

Install the CLI first:

```bash
npm install -g nakata-cli
```

The npm package is `nakata-cli`; it installs the `nakata` command.

Coming from the old `svelka-cli` package? Run `npm uninstall -g svelka-cli` first: both packages provide the `nakata` command, so installing one over the other fails.
