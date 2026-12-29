#!/usr/bin/env python3
"""Persistent faster-whisper worker (tiny) for attendance name typing.
Loads the model once at boot so a name request does not pay model
download/load every time on Render's small CPU. Protocol: one JSON
line in {file, language, prompt}, one JSON line out {text}.
Prints {"ready":true} once the model is loaded."""
import sys, json, os
os.environ.setdefault("OMP_NUM_THREADS", "1")
from faster_whisper import WhisperModel
model = WhisperModel("tiny", device="cpu", compute_type="int8", cpu_threads=1, num_workers=1)
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    try:
        req = json.loads(line)
        segments, _ = model.transcribe(req["file"], beam_size=1,
                                       language=req.get("language") or None,
                                       initial_prompt=req.get("prompt") or None,
                                       condition_on_previous_text=False)
        text = " ".join(s.text.strip() for s in segments).strip()
        print(json.dumps({"text": text}, ensure_ascii=False), flush=True)
    except Exception as e:
        print(json.dumps({"text": "", "error": str(e)[:200]}), flush=True)
