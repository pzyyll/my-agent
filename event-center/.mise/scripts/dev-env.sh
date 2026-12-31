#!/usr/bin/env bash
# Source this file. It exports the local API environment and never prints secrets.
set -o pipefail
eval "$(go -C .mise/devtool run . print-env)"
