"""Run a packaged OK app in its own embedded Python environment."""

import json
import os
from pathlib import Path
import runpy
import sys


def main():
    app_directory = Path(sys.argv[1])
    working_directory = app_directory / "working"
    entry = working_directory / "main.py"
    metadata_path = app_directory / "app.json"
    try:
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        metadata = {}

    for name in ("PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV", "PYAPPIFY_PID"):
        os.environ.pop(name, None)
    os.environ["PYAPPIFY_APP_JSON_PATH"] = str(metadata_path)
    os.environ["PYAPPIFY_UPGRADEABLE"] = "0"
    for key in ("current_version", "current_profile", "pyappify_app_name", "pyappify_app_id"):
        value = metadata.get(key)
        if value is not None:
            name = {
                "current_version": "PYAPPIFY_APP_VERSION",
                "current_profile": "PYAPPIFY_APP_PROFILE",
            }.get(key, key.upper())
            os.environ[name] = str(value)

    os.chdir(working_directory)
    sys.path.insert(0, str(working_directory))
    sys.argv = [str(entry), *sys.argv[2:]]
    runpy.run_path(str(entry), run_name="__main__")


if __name__ == "__main__":
    main()
