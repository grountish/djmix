"""madmom beats + downbeats for every library track, as a referee for scripts/gridAudit.ts.

Needs a Python 3.10 venv with madmom from git (numpy < 2):
  uv venv --python 3.10 venv && source venv/bin/activate
  uv pip install setuptools wheel "numpy<2" scipy cython mido
  uv pip install --no-build-isolation "git+https://github.com/CPJKU/madmom.git"
Audio is decoded by madmom via ffmpeg. Run N shards in parallel (~1 min per track each):
  python -I run_madmom.py <outDir> <shard> <shards>
Writes <outDir>/<fileName>.json {downbeat_track: [[time, beatInBar], ...], beats: [...]} and the raw
activations as .act.npy. Tempo is quantised to 100 fps intervals (±1–3% off on some tracks).
"""
import json, os, sys, time, warnings
warnings.filterwarnings('ignore')
import numpy as np
from madmom.features.downbeats import RNNDownBeatProcessor, DBNDownBeatTrackingProcessor
from madmom.features.beats import RNNBeatProcessor, DBNBeatTrackingProcessor
lib=json.load(open(os.path.expanduser('~/Library/Application Support/djmix/track-library.json')))
outdir=sys.argv[1]; shard=int(sys.argv[2]); shards=int(sys.argv[3])
os.makedirs(outdir, exist_ok=True)
rnn_db=RNNDownBeatProcessor(); dbn_db=DBNDownBeatTrackingProcessor(beats_per_bar=[4], fps=100, min_bpm=55, max_bpm=215)
rnn_b=RNNBeatProcessor(); dbn_b=DBNBeatTrackingProcessor(fps=100, min_bpm=55, max_bpm=215)
for i,t in enumerate(lib):
    if i%shards!=shard: continue
    name=t['fileName']; out=os.path.join(outdir, name+'.json')
    if os.path.exists(out): continue
    t0=time.time()
    try:
        act=rnn_db(t['filePath']); db=dbn_db(act)
        bact=rnn_b(t['filePath']); beats=dbn_b(bact)
        np.save(os.path.join(outdir, name+'.act.npy'), act.astype(np.float32))
        json.dump({'file':t['filePath'],'downbeat_track':db.tolist(),'beats':beats.tolist(),'seconds':round(time.time()-t0,1)}, open(out,'w'))
        print(f"{name[:48]:48} beats={len(db):5d} downbeats={int((db[:,1]==1).sum())} {round(time.time()-t0,1)}s", flush=True)
    except Exception as e:
        print(f"{name[:48]:48} FAILED {e}", flush=True); json.dump({'error':str(e)}, open(out,'w'))
