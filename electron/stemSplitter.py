"""
Takes the bassline out of tracks with Demucs, one request at a time. Started by stems.cjs with its
own Python environment. Requests come in on stdin and answers go out on stdout, a JSON object per
line: {"id", "file", "out"} -> {"id", "ok", "seconds"} or {"id", "ok": false, "error"}.

The bassline is written as 16-bit FLAC at 44.1 kHz and HALF its level (a part may peak above the
track it came from), sample for sample in step with the track as the app decodes it.
"""
import json
import os
import subprocess
import sys
import time

import numpy as np
import soundfile as sf
import torch
from demucs.apply import apply_model
from demucs.pretrained import get_model

RATE = 44100
MODEL = "htdemucs"
STORED_GAIN = 0.5


def decode(path):
    command = ["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-f", "f32le", "-ac", "2", "-ar", str(RATE), "-"]
    pcm = subprocess.run(command, capture_output=True, check=True).stdout
    return torch.from_numpy(np.frombuffer(pcm, dtype=np.float32).reshape(-1, 2).T.copy())


def load_model(device):
    """The model, resting as long as it works: the window's own drawing needs the graphics chip too."""
    model = get_model(MODEL).eval()
    started = [0.0]

    def rest(*_):
        if device == "mps":
            torch.mps.synchronize()
        time.sleep(time.monotonic() - started[0])

    for part in getattr(model, "models", [model]):
        part.register_forward_pre_hook(lambda *_: started.__setitem__(0, time.monotonic()))
        part.register_forward_hook(rest)
    return model


def bassline(model, device, track):
    mono = track.mean(0)
    mean, spread = mono.mean(), mono.std()
    if spread < 1e-6:
        return torch.zeros_like(track)
    with torch.no_grad():
        parts = apply_model(model, ((track - mean) / spread)[None], device=device, shifts=0, split=True, overlap=0.25)[0]
    return parts[model.sources.index("bass")].cpu() * spread


def write(path, audio):
    draft = path + ".part"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    sf.write(draft, (audio * STORED_GAIN).clamp(-1, 1).T.numpy(), RATE, format="FLAC", subtype="PCM_16")
    os.replace(draft, path)


def main():
    os.nice(10)
    torch.set_num_threads(2)
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = None
    for line in sys.stdin:
        job = json.loads(line)
        started = time.monotonic()
        try:
            model = model or load_model(device)
            write(job["out"], bassline(model, device, decode(job["file"])))
            answer = {"id": job["id"], "ok": True, "seconds": round(time.monotonic() - started, 1)}
        except subprocess.CalledProcessError as error:
            answer = {"id": job["id"], "ok": False, "error": error.stderr.decode(errors="replace").strip()[-300:]}
        except Exception as error:  # one bad track must not end the run
            answer = {"id": job["id"], "ok": False, "error": f"{type(error).__name__}: {error}"[:300]}
        print(json.dumps(answer), flush=True)


main()
