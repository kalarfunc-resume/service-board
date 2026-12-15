#!/bin/bash
/opt/venv/bin/python - <<'PY'
mods = ["torch", "transformers", "fastapi", "uvicorn", "torchaudio", "sentence_transformers", "funasr", "numpy"]
for name in mods:
    try:
        mod = __import__(name)
        print(f"{name:22s} {getattr(mod, '__version__', 'ok')}")
    except Exception as exc:
        print(f"{name:22s} MISSING ({exc.__class__.__name__})")
import torch
print("cuda available:", torch.cuda.is_available())
PY
