#!/bin/bash
# 把 embedding / reranker / asr 权重从 NTFS 搬进 ext4（vLLM 从 /mnt 读会慢）
set -e
mkdir -p /opt/models/bge-small-zh-v1.5 /opt/models/bge-reranker-base /opt/models/asr

echo '=== embedding'
cp -r /mnt/g/Models/embedding/bge-small-zh-v1.5/. /opt/models/bge-small-zh-v1.5/
echo '=== reranker'
cp -r /mnt/g/Models/reranker/bge-reranker-base/. /opt/models/bge-reranker-base/
echo '=== asr'
cp -r /mnt/g/Models/asr/. /opt/models/asr/

du -sh /opt/models/bge-small-zh-v1.5 /opt/models/bge-reranker-base /opt/models/asr

echo '=== vllm task 选项'
/opt/venv/bin/vllm serve --help 2>&1 | grep -iE '^\s+--task|task.*generate.*embed|choices' | head -12
