#!/usr/bin/env sh
# Start the WSI Viewer: create a virtual environment on first run, then start the server.
set -e
cd "$(dirname "$0")"
PY=$(command -v python3 || command -v python)
if [ ! -x .venv/bin/python ]; then
  echo "Creating virtual environment and installing packages..."
  "$PY" -m venv .venv
  .venv/bin/pip install --upgrade pip >/dev/null
  .venv/bin/pip install -r requirements.txt
fi
exec .venv/bin/python app.py
