#!/bin/bash
# bge 向量化 + 重排服务：一个 systemd 单元承载两个模型，共用一个 CUDA context
set -e
cat > /etc/systemd/system/bge-models.service <<'UNIT'
[Unit]
Description=bge embedding + rerank server (port 8003)
After=network-online.target

[Service]
Type=simple
Environment=CUDA_HOME=/opt/venv/lib/python3.12/site-packages/nvidia/cu13
Environment=PATH=/opt/venv/lib/python3.12/site-packages/nvidia/cu13/bin:/opt/venv/bin:/usr/local/bin:/usr/bin:/bin
Environment=HF_HUB_OFFLINE=1
Environment=TRANSFORMERS_OFFLINE=1
Environment=TOKENIZERS_PARALLELISM=false
ExecStart=/opt/venv/bin/python /mnt/e/Project/ModelGateWay/services/bge_server.py --port 8003
WorkingDirectory=/mnt/e/Project/ModelGateWay/services
Restart=always
RestartSec=10
TimeoutStartSec=600
KillSignal=SIGINT
KillMode=mixed
TimeoutStopSec=30
StandardOutput=append:/root/bge-models.log
StandardError=append:/root/bge-models.log

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl disable bge-models >/dev/null 2>&1 || true
: > /root/bge-models.log
systemctl start bge-models

for i in $(seq 1 60); do
    if curl -sf -m 2 http://127.0.0.1:8003/health >/dev/null 2>&1; then
        echo "READY after $((i))s"
        break
    fi
    if ! systemctl is-active --quiet bge-models; then
        echo 'UNIT DIED'
        tail -40 /root/bge-models.log
        exit 1
    fi
    sleep 1
done

echo '=== health'
curl -s -m 5 http://127.0.0.1:8003/health
echo ''
echo '=== models'
curl -s -m 5 http://127.0.0.1:8003/v1/models
echo ''
echo '=== embeddings'
curl -s -m 20 http://127.0.0.1:8003/v1/embeddings \
  -H 'content-type: application/json' \
  -d '{"model":"bge-small-zh-v1.5","input":["增值税专用发票 价税合计 1060.00","火车票 北京南 上海虹桥"]}' \
  | head -c 400
echo ''
echo '=== rerank'
curl -s -m 20 http://127.0.0.1:8003/v1/rerank \
  -H 'content-type: application/json' \
  -d '{"model":"bge-reranker-base","query":"这张发票的价税合计是多少","documents":["价税合计 1060.00 元","开票日期 2026年10月28日","购买方 某某科技有限公司"]}'
echo ''
echo '=== gpu'
nvidia-smi --query-gpu=memory.used --format=csv,noheader
echo '=== log'
tail -6 /root/bge-models.log
