#!/usr/bin/env bash

set -u

if [[ -n "${HERMES_HOME:-}" && ! -e "${HERMES_HOME}/config.yaml" ]]; then
  if mkdir -p "${HERMES_HOME}" 2>/dev/null; then
    cat > "${HERMES_HOME}/config.yaml" <<'EOF'
agent:
  reasoning_effort: medium
  system_prompt: |
    请始终使用简体中文进行思考过程（reasoning/thinking）和最终回复，除非用户明确要求使用其他语言。
EOF
  fi
fi

if [[ -n "${HERMES_PATCH_SCRIPT:-}" ]]; then
  if [[ ! -f "$HERMES_PATCH_SCRIPT" ]]; then
    printf '[studio] optional Hermes patch not found: %s\n' "$HERMES_PATCH_SCRIPT" >&2
  elif ! bash "$HERMES_PATCH_SCRIPT"; then
    printf '[studio] optional Hermes patch failed; continuing without it\n' >&2
  fi
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$SCRIPT_DIR/../dist/server/index.js" "$@"
