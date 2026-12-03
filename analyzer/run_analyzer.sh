#!/bin/bash
# simulator-video/analyzer/run_analyzer.sh

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Load .env.local when GEMINI_API_KEY is not already exported
if [ -z "$GEMINI_API_KEY" ] && [ -f "$SCRIPT_DIR/.env.local" ]; then
  set -a
  # shellcheck source=/dev/null
  source "$SCRIPT_DIR/.env.local"
  set +a
fi

if [ -z "$GEMINI_API_KEY" ]; then
  echo "No GEMINI_API_KEY set. The script will attempt to use gcloud and Vertex AI."
  echo "Tip: copy .env.local.example to .env.local and add your key,"
  echo "     or: export GEMINI_API_KEY=..."
  echo ""
fi

node "$SCRIPT_DIR/index.js" "$@"
