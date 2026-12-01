#!/usr/bin/env python3
"""
monday_status.py -- tells a fish's monday.com item where it is, so no
submission can sit somewhere with nobody knowing (2026-12-01: an
expired GitHub token and refused paper drawings both did, for weeks).

Sets the item's "Fish pipeline" status and leaves a comment on it.
The Cloudflare Worker (cloudflare-worker.js) creates that column and
uses the same labels; its daily check emails anything that needs a
person. Never fails the workflow that calls it -- reporting is a
courtesy, the fish itself matters more.

Usage (from the workflows):
    monday_status.py --item 123 --status "Waiting for review" --comment "..."
    monday_status.py --from-failure          # add-fish.yml, after a refusal
    monday_status.py --from-pr-closed        # notify-fish-added.yml

Needs MONDAY_API_TOKEN; ITEM_ID / PR_BODY / PR_MERGED / RUN_URL come
from the workflow's environment.
"""

import argparse
import json
import os
import re
from pathlib import Path

import requests

MONDAY_API_URL = "https://api.monday.com/v2"
# Same board and column title as cloudflare-worker.js.
BOARD_ID = 18423129148
STATUS_TITLE = "Fish pipeline"

FAIL_REASON_FILE = "/tmp/fish_fail_reason.txt"
FAIL_KIND_FILE = "/tmp/fish_fail_kind.txt"
ITEM_ID_PATTERN = re.compile(r"monday-item-id:\s*(\d+)")


def gql(query, variables, token):
    resp = requests.post(
        MONDAY_API_URL,
        json={"query": query, "variables": variables},
        headers={"Authorization": token, "Content-Type": "application/json", "API-Version": "2024-10"},
        timeout=20,
    )
    resp.raise_for_status()
    data = resp.json()
    if data.get("errors"):
        raise RuntimeError(json.dumps(data["errors"]))
    return data["data"]


def status_column_id(token):
    data = gql("query ($b: [ID!]) { boards(ids: $b) { columns { id title } } }", {"b": [BOARD_ID]}, token)
    for col in data["boards"][0]["columns"]:
        if col["title"] == STATUS_TITLE:
            return col["id"]
    made = gql(
        "mutation ($b: ID!, $t: String!) { create_column(board_id: $b, title: $t, column_type: status) { id } }",
        {"b": BOARD_ID, "t": STATUS_TITLE},
        token,
    )
    return made["create_column"]["id"]


def report(item_id, status, comment):
    token = os.environ.get("MONDAY_API_TOKEN")
    if not token or not item_id:
        print("No monday token or item ID -- nothing to report.")
        return
    try:
        col = status_column_id(token)
        gql(
            "mutation ($b: ID!, $i: ID!, $c: String!, $v: String!) {"
            " change_simple_column_value(board_id: $b, item_id: $i, column_id: $c, value: $v, create_labels_if_missing: true) { id } }",
            {"b": BOARD_ID, "i": str(item_id), "c": col, "v": status},
            token,
        )
        if comment:
            gql("mutation ($i: ID!, $t: String!) { create_update(item_id: $i, body: $t) { id } }", {"i": str(item_id), "t": comment}, token)
        print(f"monday item {item_id}: {status}")
    except Exception as e:  # never fail the workflow over a status note
        print(f"::warning::Couldn't update monday item {item_id}: {e}")


def read(path):
    try:
        return Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--item")
    p.add_argument("--status")
    p.add_argument("--comment", default="")
    p.add_argument("--from-failure", action="store_true")
    p.add_argument("--from-pr-closed", action="store_true")
    a = p.parse_args()

    if a.from_failure:
        item = os.environ.get("ITEM_ID", "")
        kind = read(FAIL_KIND_FILE)
        reason = read(FAIL_REASON_FILE) or "The GitHub job stopped without saying why."
        run = os.environ.get("RUN_URL", "")
        if kind == "cutout":
            report(item, "Needs a cut-out", reason)
        else:
            report(item, "Needs attention", f"{reason}\n\nWhat GitHub did: {run}\nTo try again after fixing it, set Fish pipeline to Send again.")
        return

    if a.from_pr_closed:
        m = ITEM_ID_PATTERN.search(os.environ.get("PR_BODY", ""))
        if not m:
            print("No monday item ID in this pull request -- nothing to report.")
            return
        if os.environ.get("PR_MERGED") == "true":
            report(m.group(1), "Live", "Merged: the fish is in the pond.")
        else:
            report(m.group(1), "Closed", "The pull request was closed without merging, so this fish isn't in the pond. To send it again, set Fish pipeline to Send again.")
        return

    report(a.item, a.status, a.comment)


if __name__ == "__main__":
    main()
