#!/bin/bash
# Legacy compatibility wrapper.
exec bash "$(cd "$(dirname "$0")" && pwd)/install-nakata-peer-tunnel-macos.sh" "$@"
