#!/bin/bash
# Legacy compatibility wrapper. Use scripts/build-nakata.sh.
exec bash "$(cd "$(dirname "$0")" && pwd)/build-nakata.sh" "$@"
