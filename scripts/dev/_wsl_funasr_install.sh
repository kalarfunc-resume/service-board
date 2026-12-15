#!/bin/bash
# FunASR 装进 /opt/venv（复用它的 torch，避免再下一份 2.5GB 的 cu130）
# 装之前存一份 freeze，万一 funasr 把 numpy/transformers 降级导致 vLLM 起不来可以照着回滚
set -e
MIRROR=https://pypi.tuna.tsinghua.edu.cn/simple

rm -rf /opt/venv-funasr

/opt/venv/bin/pip freeze > /root/venv-freeze-before-funasr.txt
echo "freeze 已存：$(wc -l < /root/venv-freeze-before-funasr.txt) 个包"

/opt/venv/bin/pip install -q -i "$MIRROR" funasr python-multipart

echo '=== 关键版本'
/opt/venv/bin/python - <<'PY'
import torch, transformers, numpy
print("torch", torch.__version__, "cuda", torch.cuda.is_available())
print("transformers", transformers.__version__)
print("numpy", numpy.__version__)
import funasr
print("funasr", funasr.__version__)
PY

echo '=== vLLM 是否仍然可用'
/opt/venv/bin/python -c "import vllm; print('vllm', vllm.__version__, 'ok')"
ls -l /root/venv-freeze-before-funasr.txt
