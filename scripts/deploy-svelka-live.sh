#!/bin/bash
# Legacy compatibility wrapper. Use scripts/deploy-nakata-live.sh.
exec bash "$(cd "$(dirname "$0")" && pwd)/deploy-nakata-live.sh" "$@"
