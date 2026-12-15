import json
import os
import sys
import time

# 本机网关工程路径真源在 config/local.json（整目录 gitignore），模板里不写绝对路径。
_local_cfg = os.path.join(os.path.dirname(__file__), '..', '..', 'config', 'local.json')
with open(_local_cfg, encoding='utf-8') as _f:
    _paths = json.load(_f)['paths']

sys.path.insert(0, _paths['gatewayRoot'])

t0 = time.perf_counter()
import gateway  # noqa: E402

print(f"import gateway      : {(time.perf_counter() - t0) * 1000:7.1f} ms")

t = time.perf_counter()
reg = gateway.load_registry(os.path.join(_paths['gatewayRoot'], 'models.json'))
print(f"load_registry       : {(time.perf_counter() - t) * 1000:7.1f} ms  models={len(reg.models)}")

t = time.perf_counter()
used = gateway.gpu_used_mib()
print(f"gpu_used_mib        : {(time.perf_counter() - t) * 1000:7.1f} ms  -> {used}")

for mid, model in reg.models.items():
    if model.get("kind") != "llm" or not model.get("enabled"):
        continue
    inst = gateway.ExternalModel(
        model["endpoint"], 5.0, runtime=model.get("runtime"), model_id=mid
    )
    t = time.perf_counter()
    state = inst.state()
    print(f"state({mid:26s}): {(time.perf_counter() - t) * 1000:7.1f} ms  -> {bool(state)}")
    inst.close()

t = time.perf_counter()
reg.plans([])
print(f"plans(all scenarios) : {(time.perf_counter() - t) * 1000:7.1f} ms")
