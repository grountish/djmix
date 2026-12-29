#!/bin/sh
# Installs what splits tracks into parts (Demucs, in a Python environment of its own) into the
# app's data folder. Run once; about 600 MB. Needs uv and ffmpeg (brew install uv ffmpeg).
set -eu
root="${1:-$HOME/Library/Application Support/djmix}/stems"
for tool in uv ffmpeg; do
  command -v "$tool" >/dev/null || { echo "$tool is missing: brew install $tool" >&2; exit 1; }
done
mkdir -p "$root"
uv venv --quiet --allow-existing --python 3.11 "$root/env"
uv pip install --quiet --python "$root/env/bin/python" "torch==2.7.1" "torchaudio==2.7.1" "numpy<2" soundfile "demucs==4.0.1"
TORCH_HOME="$root/model" "$root/env/bin/python" -c "from demucs.pretrained import get_model; get_model('htdemucs')"
echo "Ready: DJ Mix splits the library's tracks from its next start."
