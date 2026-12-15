#!/bin/bash
# paraformer 语音识别服务（FunASR 三件套跑在一个进程里）
set -e
cat > /etc/systemd/system/asr-paraformer.service <<'UNIT'
[Unit]
Description=paraformer ASR server (FunASR, port 8004)
After=network-online.target

[Service]
Type=simple
Environment=CUDA_HOME=/opt/venv/lib/python3.12/site-packages/nvidia/cu13
Environment=PATH=/opt/venv/lib/python3.12/site-packages/nvidia/cu13/bin:/opt/venv/bin:/usr/local/bin:/usr/bin:/bin
Environment=HF_HUB_OFFLINE=1
Environment=TRANSFORMERS_OFFLINE=1
Environment=MODELSCOPE_CACHE=/root/.cache/modelscope
ExecStart=/opt/venv/bin/python /mnt/e/Project/ModelGateWay/services/asr_server.py --port 8004
WorkingDirectory=/mnt/e/Project/ModelGateWay/services
Restart=always
RestartSec=15
TimeoutStartSec=600
KillSignal=SIGINT
KillMode=mixed
TimeoutStopSec=30
StandardOutput=append:/root/asr-paraformer.log
StandardError=append:/root/asr-paraformer.log

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl disable asr-paraformer >/dev/null 2>&1 || true
: > /root/asr-paraformer.log
systemctl start asr-paraformer

for i in $(seq 1 120); do
    if curl -sf -m 2 http://127.0.0.1:8004/health >/dev/null 2>&1; then
        echo "READY after ${i}s"
        break
    fi
    if ! systemctl is-active --quiet asr-paraformer; then
        echo 'UNIT DIED'
        tail -40 /root/asr-paraformer.log
        exit 1
    fi
    sleep 1
done

echo '=== health'
curl -s -m 5 http://127.0.0.1:8004/health
echo ''
echo '=== models'
curl -s -m 5 http://127.0.0.1:8004/v1/models
echo ''
echo '=== asr'
curl -s -m 120 http://127.0.0.1:8004/v1/asr \
  -H 'content-type: application/json' \
  -d '{"path":"/opt/models/asr/paraformer-large-zh/example/asr_example.wav"}'
echo ''
echo '=== gpu'
nvidia-smi --query-gpu=memory.used --format=csv,noheader
echo '=== log'
tail -8 /root/asr-paraformer.log
