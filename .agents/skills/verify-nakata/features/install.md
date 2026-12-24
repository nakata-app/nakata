# Install

## Sub-features
- install-01 · Read the new symlink through the independent checker. Reinstallation and verification must reject the drift.

## How to get to it (user POV)
Use skill-install with a local directory, then edit a supporting file.

## Driving it with drive
Run the doctor first.
- Run `.agents/skills/verify-nakata/drive install` and open install.log in the printed directory. Read the new symlink through the independent checker. Reinstallation and verification must reject the drift.

## Gotchas
All writes are isolated under a temporary home. Never test on a real installation.
