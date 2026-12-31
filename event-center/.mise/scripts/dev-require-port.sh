#!/usr/bin/env bash
# Fail when a local dev port is already taken. Does not stop the listener.
set -euo pipefail
exec go -C .mise/devtool run . port "${1:?port}" "${2:?label}"
