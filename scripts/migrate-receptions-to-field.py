#!/usr/bin/env python3
"""Copy legacy Cafe receipts to the Field reception ledger for one tenant."""

import argparse
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
import subprocess
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


JST = timezone(timedelta(hours=9))
LEDGER = "/v1/erp/usage-receptions"
CAFE = "https://fieldcafe-api.txcloud.app"
FIELD = "https://tachyon-field-api.txcloud.app"
PAGE_SIZE = 100


def request(base, path, headers, *, query=None, body=None):
    url = base + path
    if query:
        url += "?" + urlencode(query)
    payload = json.dumps(body).encode() if body is not None else None
    with urlopen(Request(url, data=payload, headers=headers), timeout=30) as response:
        return json.load(response)


def cafe_receipts(headers):
    cursor = {}
    while True:
        page = request(CAFE, "/v1/receptions", headers, query={"limit": PAGE_SIZE, **cursor})
        yield from page["receptions"]
        if not page["hasMore"]:
            return
        last = page["receptions"][-1]
        cursor = {"beforeReceivedAt": last["receivedAt"], "beforeId": last["receptionId"]}


def field_receipts(headers):
    offset = 0
    while True:
        page = request(
            FIELD, LEDGER, headers,
            query={"limit": PAGE_SIZE, "offset": offset, "includeCancelled": "true"},
        )
        yield from page["items"]
        offset += len(page["items"])
        if offset >= page["total"]:
            return
        if not page["items"]:
            raise ValueError("Field pagination returned an empty page before the total")


def name_key(name):
    return "".join(name.split())


def field_payload(receipt, membership):
    customer_id = receipt["customer"]["customerId"]
    if membership["customer"]["id"] != customer_id:
        raise ValueError("Field returned a different customer")
    active_by_name = defaultdict(list)
    for subject in membership["subjects"]:
        if subject["subjectType"] == "dog" and not subject["archived"]:
            active_by_name[name_key(subject["name"])].append(subject["id"])
    subject_ids = []
    for dog in receipt["dogs"]:
        matches = active_by_name[name_key(dog["name"])]
        if len(matches) != 1:
            raise ValueError("a dog does not match exactly one active Field subject")
        subject_ids.append(matches[0])
    if len(set(subject_ids)) != receipt["dogCount"]:
        raise ValueError("Field subjects do not match the Cafe receipt's dog count")
    received_at = datetime.fromisoformat(receipt["receivedAt"]).replace(tzinfo=JST)
    return {
        "requestKey": f"cafe-reception-{receipt['receptionId']}",
        "customerId": customer_id,
        "subjectIds": sorted(subject_ids),
        "receivedAt": received_at.isoformat(timespec="milliseconds"),
        "note": (
            f"Field Cafe 受付番号 {receipt['receptionNumber']} / "
            f"{receipt['dogCount']}頭 / {receipt['totalAmount']}円"
        ),
    }


def field_identity(row):
    return (
        row["customerId"],
        datetime.fromisoformat(row["receivedAt"]),
        tuple(sorted(subject["id"] for subject in row["subjects"])),
    )


def payload_identity(payload):
    return (
        payload["customerId"],
        datetime.fromisoformat(payload["receivedAt"]),
        tuple(payload["subjectIds"]),
    )


def plan(receipts, existing, memberships):
    field_by_identity = defaultdict(list)
    for row in existing:
        field_by_identity[field_identity(row)].append(row)
    payloads = [field_payload(row, memberships[row["customer"]["customerId"]]) for row in receipts]
    cafe_by_identity = {payload_identity(payload): payload for payload in payloads}
    if len(cafe_by_identity) != len(payloads):
        raise ValueError("several Cafe receipts have the same customer, time and subjects")
    field_only = field_by_identity.keys() - cafe_by_identity.keys()
    for identity, payload in cafe_by_identity.items():
        matches = field_by_identity.get(identity, [])
        if len(matches) > 1:
            raise ValueError(f"{payload['requestKey']}: multiple Field matches")
        if matches:
            continue
        customer, received_at, subject_ids = identity
        for other_customer, other_at, other_subjects in field_only:
            same_day = other_at.astimezone(JST).date() == received_at.date()
            if customer == other_customer and same_day and (not other_subjects or other_subjects == subject_ids):
                raise ValueError(f"{payload['requestKey']}: possible existing Field reception")
        yield payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tenant-id", required=True)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--platform-id", required=True)
    parser.add_argument("--apply", action="store_true", help="write the reviewed migration to Field")
    parser.add_argument("--expect-new", type=int, help="required number of new rows for this run")
    args = parser.parse_args()
    if args.apply and args.expect_new is None:
        parser.error("--apply requires --expect-new")
    token = subprocess.check_output(
        ["tachyon", "auth", "token", "--profile", args.profile, "--tenant-id", args.tenant_id],
        text=True,
    ).strip()
    headers = {
        "Authorization": f"Bearer {token}",
        "x-operator-id": args.tenant_id,
        "x-platform-id": args.platform_id,
        "Content-Type": "application/json",
    }
    receipts = list(cafe_receipts(headers))
    existing = list(field_receipts(headers))
    memberships = {
        customer_id: request(FIELD, "/v1/erp/membership/customers/" + quote(customer_id, safe=""), headers)
        for customer_id in dict.fromkeys(row["customer"]["customerId"] for row in receipts)
    }
    pending = list(plan(receipts, existing, memberships))
    print(f"Cafe receipts={len(receipts)}, Field rows={len(existing)}, already matched={len(receipts) - len(pending)}, new={len(pending)}")
    if args.expect_new is not None and args.expect_new != len(pending):
        raise SystemExit("New-row count differs from --expect-new")
    if not args.apply:
        return
    for payload in pending:
        try:
            saved = request(FIELD, LEDGER, headers, body=payload)
        except HTTPError as error:
            raise SystemExit(f"{payload['requestKey']}: Field returned HTTP {error.code}") from None
        if field_identity(saved) != payload_identity(payload):
            raise SystemExit(f"{payload['requestKey']}: Field returned an unexpected identity")
    if list(plan(receipts, list(field_receipts(headers)), memberships)):
        raise SystemExit("Some Cafe receipts are missing from Field after the migration")
    print(f"Applied={len(pending)}; verified all {len(receipts)} Cafe receipts in Field")


if __name__ == "__main__":
    try:
        main()
    except (HTTPError, ValueError) as error:
        raise SystemExit(str(error)) from None
