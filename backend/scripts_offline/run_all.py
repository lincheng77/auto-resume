"""Run each offline suite in a fresh interpreter to isolate its import stubs."""

import subprocess
import sys
from pathlib import Path


def main() -> int:
    scripts = sorted(Path(__file__).parent.glob("*_unit.py"))
    if not scripts:
        raise RuntimeError("No offline suites found")
    failed = []
    for script in scripts:
        if subprocess.run([sys.executable, str(script)]).returncode:
            failed.append(script.name)
    if failed:
        print("Failed suites:", ", ".join(failed), file=sys.stderr)
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
