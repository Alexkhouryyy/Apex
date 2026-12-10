#!/usr/bin/env bash
# Setup helper for the voice AI agent.
set -eo pipefail

cd "$(dirname "$0")"

echo "==> Voice AI Agent setup"

# 1. Python deps
echo "==> Installing Python dependencies..."
python3 -m pip install -r requirements.txt

# 2. System deps (Linux only)
if [[ "$(uname)" == "Linux" ]]; then
    if ! command -v xdotool &> /dev/null; then
        echo "==> Installing xdotool (sudo required)..."
        sudo apt-get update && sudo apt-get install -y xdotool espeak portaudio19-dev
    fi
    if ! command -v tesseract &> /dev/null; then
        echo "==> Installing tesseract-ocr (for vision precision)..."
        sudo apt-get install -y tesseract-ocr
    fi
    if ! command -v xclip &> /dev/null; then
        sudo apt-get install -y xclip
    fi
fi

# 3. Playwright Chromium
echo "==> Installing Playwright Chromium..."
python3 -m playwright install chromium 2>&1 | tail -5 || echo "    (Playwright install skipped — install manually if browser tools fail)"

# 4. .env file
if [[ ! -f .env ]]; then
    cp .env.example .env
    echo ""
    echo "==> Created .env from template."
    echo "    Open .env to configure your model."
    echo ""
else
    echo "==> .env exists, leaving it alone."
fi

# 5. Check the selected model's settings.
python3 -m scripts.setup_model_key --check

echo "==> Setup complete."
echo ""
echo "Run with:"
echo "    python3 main.py --text       # text mode (works without mic/speakers)"
echo "    python3 main.py              # voice mode"
echo ""
