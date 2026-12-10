#!/usr/bin/env python3
"""Toyin VPS installer companion: OS/runtime preflight and egg bundle validator."""
import json, pathlib, platform, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent
SUPPORTED = {
    "Ubuntu": {"20.04", "22.04", "24.04"},
    "Debian": {"11", "12", "13"},
}

def run(command):
    try:
        return subprocess.check_output(command, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return "not installed"

def main():
    print("TOYIN VPS PTERO INSTALLER — Python companion")
    print(f"System: {platform.system()} {platform.release()} ({platform.machine()})")
    print(f"Python: {platform.python_version()}")
    os_release = pathlib.Path("/etc/os-release")
    data = {}
    if os_release.exists():
        for line in os_release.read_text().splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                data[k] = v.strip('"')
    name, version = data.get("PRETTY_NAME", "Unknown OS"), data.get("VERSION_ID", "")
    distro = data.get("ID", "").lower()
    friendly = "Ubuntu" if distro == "ubuntu" else "Debian" if distro == "debian" else distro
    print(f"Distribution: {name}")
    ok = version in SUPPORTED.get(friendly, set())
    print("OS support target:", "SUPPORTED" if ok else "NOT IN SUPPORTED MATRIX")
    for cmd in (["node", "--version"], ["npm", "--version"], ["python3", "--version"],
                ["php", "--version"], ["docker", "--version"], ["systemctl", "--version"]):
        print(f"{cmd[0]}: {run(cmd).splitlines()[0]}")
    for filename in ("python.json", "nodejs.json"):
        path = ROOT / filename
        try:
            egg = json.loads(path.read_text())
            print(f"{filename}: valid JSON — {egg.get('name', 'unnamed')} egg")
        except Exception as exc:
            print(f"{filename}: INVALID — {exc}")
            return 2
    return 0 if ok else 1

if __name__ == "__main__":
    sys.exit(main())
