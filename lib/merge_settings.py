import json
import sys
from collections.abc import Mapping
from pathlib import Path


def merge(dst, src):
    for key, value in src.items():
        if value is None:
            dst.pop(key, None)
        elif key in dst and isinstance(dst[key], Mapping) and isinstance(value, Mapping):
            merge(dst[key], value)
        else:
            dst[key] = value


live, layers = Path(sys.argv[1]), [Path(p) for p in sys.argv[2:]]
if live.suffix == ".json":
    doc = json.loads(live.read_text()) if live.exists() else {}
    for layer in layers:
        merge(doc, json.loads(layer.read_text()))
    sys.stdout.write(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
else:
    import tomlkit

    doc = tomlkit.parse(live.read_text()) if live.exists() else tomlkit.document()
    for layer in layers:
        merge(doc, tomlkit.parse(layer.read_text()))
    sys.stdout.write(tomlkit.dumps(doc))
