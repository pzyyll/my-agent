#!/usr/bin/env bash
# Ensure the local development database exists and is accepting connections.
set -euo pipefail
exec go -C .mise/devtool run . postgres
