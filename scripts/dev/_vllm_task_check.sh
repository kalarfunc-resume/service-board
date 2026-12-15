#!/bin/bash
echo '=== help 里含 task/embed/score 的行'
/opt/venv/bin/vllm serve --help 2>&1 | grep -inE 'task|embed|rerank|score' | head -25

echo '=== EngineArgs 字段'
/opt/venv/bin/python - <<'PY'
from vllm.engine.arg_utils import EngineArgs
import dataclasses
names = [f.name for f in dataclasses.fields(EngineArgs)]
print([n for n in names if 'task' in n or 'runner' in n or 'pooling' in n])
PY
