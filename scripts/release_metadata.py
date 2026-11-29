"""Validate release inputs and keep desktop package versions in step."""

import argparse
import json
import os
from pathlib import Path
import re
import tomllib


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def versions(root):
    cargo = tomllib.loads((root / "src-tauri/Cargo.toml").read_text(encoding="utf-8"))["package"]
    lock = tomllib.loads((root / "src-tauri/Cargo.lock").read_text(encoding="utf-8"))["package"]
    local = [item for item in lock if item["name"] == cargo["name"] and "source" not in item]
    if len(local) != 1:
        raise ValueError("Expected one desktop crate in Cargo.lock")
    npm_lock = read_json(root / "package-lock.json")
    return {
        "Cargo.toml": cargo["version"],
        "Cargo.lock": local[0]["version"],
        "Tauri": read_json(root / "src-tauri/tauri.conf.json")["version"],
        "npm": read_json(root / "package.json")["version"],
        "npm lock": npm_lock["version"],
        "npm lock root": npm_lock["packages"][""]["version"],
    }


def check_versions(root):
    values = versions(root)
    if len(set(values.values())) != 1:
        raise ValueError(f"Desktop versions disagree: {values}")
    version = values["Cargo.toml"]
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version):
        raise ValueError("Expected a major.minor.patch desktop version")
    return version


def check_database(root, database_id):
    targets = read_json(root / "firebase.json")["firestore"]
    # An omitted build variable selects (default) at runtime.
    target = database_id or "(default)"
    if not any(item.get("database") == target and item.get("rules")
               and (root / item["rules"]).is_file() for item in targets):
        raise ValueError(f"No configured Firestore Rules deployment for {target!r}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check-database", action="store_true")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    check_versions(root)
    if args.check_database:
        check_database(root, os.environ.get("FIRESTORE_DATABASE_ID"))
    print("Release metadata checks passed")


if __name__ == "__main__":
    main()
