"""Remote Monitor agent. The system timer writes one local Linux sample per minute."""
import json
import os
import re
import sqlite3
import sys
import time
from contextlib import closing
from pathlib import Path

DB = Path("/var/lib/remote-monitor-archive/history.sqlite3")
SYSTEM_AGENT = Path("/usr/local/lib/remote-monitor-archive/agent.py")
MINUTE = 60_000
WEEK = 7 * 24 * 60
SCHEMA = """
CREATE TABLE IF NOT EXISTS samples(minute INTEGER PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS baseline(id INTEGER PRIMARY KEY CHECK(id=1), minute INTEGER, counters TEXT);
CREATE TABLE IF NOT EXISTS legacy_overlap(minute INTEGER PRIMARY KEY, payload TEXT NOT NULL);
"""


def capacity(total, available):
    used = total - available
    return {"used": used, "total": total, "percent": 100 * used / total if total else None}


def disk_capacity(stat):
    unit = stat.f_frsize or stat.f_bsize
    used = (stat.f_blocks - stat.f_bfree) * unit
    available = stat.f_bavail * unit
    space = used + available
    return {"total":stat.f_blocks * unit, "used":used, "available":available,
            "percent":(100 * used + space - 1) // space if space else None}


def mount_path(value):
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)


def mounted_disks(lines, statvfs=os.statvfs):
    candidates = []
    for line in lines:
        left, sep, right = line.rstrip("\n").partition(" - ")
        fields, details = left.split(), right.split()
        if not sep or len(fields) < 6 or len(details) < 2:
            continue
        mount, device = mount_path(fields[4]), mount_path(details[1])
        fstype = details[0]
        if mount != "/" and (fstype in ("squashfs", "iso9660") or
                             not (device.startswith("/dev/") or fstype == "zfs")):
            continue
        # One capacity per filesystem, including btrfs subvolumes and bind aliases.
        key = device if fstype in ("btrfs", "zfs") else fields[2]
        candidates.append((mount != "/", fields[3] != "/", len(mount), mount, device, key))
    disks, seen = [], set()
    for _, _, _, mount, device, key in sorted(candidates):
        if key in seen:
            continue
        try:
            cap = disk_capacity(statvfs(mount))
        except OSError:
            continue
        seen.add(key)
        disks.append({"mount":mount, "device":device, **cap})
    return disks


def read_counters():
    proc = Path("/proc")
    with (proc/"stat").open() as stream:
        cpu = [int(value) for value in stream.readline().split()[1:9]]
    if len(cpu) != 8:
        raise ValueError("invalid cpu counters")
    elapsed = float((proc/"uptime").read_text().split()[0])
    try:
        boot = (proc/"sys/kernel/random/boot_id").read_text().strip()
    except OSError:
        boot = None
    net = {}
    for line in (proc/"net/dev").read_text().splitlines()[2:]:
        name, values = line.rsplit(":", 1)
        fields = values.split()
        if name.strip() != "lo":
            net[name.strip()] = [int(fields[0]), int(fields[8])]
    return {"boot":boot, "time":elapsed, "cpu":cpu, "network":net}


def snapshot(at):
    proc = Path("/proc")
    counters = read_counters()
    mem = {}
    for line in (proc/"meminfo").read_text().splitlines():
        name, _, values = line.partition(":")
        if name in ("MemTotal","MemAvailable","SwapTotal","SwapFree"):
            mem[name] = int(values.split()[0]) * 1024
    try:
        with (proc/"self/mountinfo").open(errors="surrogateescape") as stream:
            disks = mounted_disks(stream)
    except OSError:
        disks = []
    root = next((d for d in disks if d["mount"] == "/"), None)
    disk = {k:root[k] for k in ("total","used","available","percent")} if root else disk_capacity(os.statvfs("/"))
    sample = {"at":at, "memory":capacity(mem["MemTotal"], mem["MemAvailable"]),
              "swap":capacity(mem["SwapTotal"], mem["SwapFree"]), "disk":disk, "disks":disks}
    return sample, counters


def interval_rates(before, after):
    cpu, network = None, {"rx": None, "tx": None}
    if not before or not after["boot"] or before["boot"] != after["boot"]:
        return cpu, network
    elapsed = after["time"] - before["time"]
    if not 0 < elapsed <= 150:
        return cpu, network

    ticks = [end - start for start, end in zip(before["cpu"], after["cpu"])]
    total = sum(ticks)
    if total > 0 and min(ticks) >= 0:
        cpu = 100 * (total - ticks[3] - ticks[4]) / total

    old, new = before["network"], after["network"]
    if old.keys() == new.keys():
        received = sent = 0
        for name, (rx, tx) in new.items():
            rx_delta = int(rx) - int(old[name][0])
            tx_delta = int(tx) - int(old[name][1])
            if rx_delta < 0 or tx_delta < 0:
                return cpu, network
            received += rx_delta
            sent += tx_delta
        network = {"rx": received / elapsed, "tx": sent / elapsed}
    return cpu, network



def record(db, at, sample, counters):
    minute = at // MINUTE
    db.execute("BEGIN IMMEDIATE")
    previous = db.execute("SELECT minute,counters FROM baseline WHERE id=1").fetchone()
    if previous and previous[0] >= minute:
        return
    before = json.loads(previous[1]) if previous and previous[0] == minute - 1 else None
    cpu, network = interval_rates(before, counters)
    payload = {**sample, "cpu":cpu, "network":network}
    db.execute("INSERT OR REPLACE INTO samples VALUES(?,?)", (minute, compact(payload)))
    db.execute("INSERT OR REPLACE INTO baseline VALUES(1,?,?)", (minute,compact(counters)))
    db.execute("DELETE FROM samples WHERE minute<=?", (minute-WEEK,))
    db.execute("DELETE FROM legacy_overlap WHERE minute<=?", (minute-WEEK,))


def compact(value):
    return json.dumps(value, separators=(",",":"), allow_nan=False)


def history(db, hours, now):
    minute = now // MINUTE
    # A timer may still be writing the current minute. Show it once committed.
    current = db is not None and db.execute("SELECT 1 FROM samples WHERE minute=?", (minute,)).fetchone()
    end = minute + int(bool(current))
    slots = hours * 60
    first = end - slots
    width = max(1, slots // 120)
    # One character per minute preserves exact gap boundaries at all zoom levels.
    # 0 present, 1 CPU missing, 2 network missing, 3 both missing, 4 entire sample missing.
    coverage = ["4"] * slots
    points = []
    bucket = None
    disk_runs = {}
    if db is not None:
        for slot, payload in db.execute(
                "SELECT minute,payload FROM samples WHERE minute>=? AND minute<? ORDER BY minute", (first,end)):
            point = json.loads(payload)
            index = slot - first
            net = point["network"]
            coverage[index] = str(int(point["cpu"] is None) + 2*int(net["rx"] is None or net["tx"] is None))
            for disk in point.get("disks", []):
                if disk["mount"] == "/":
                    continue
                runs = disk_runs.setdefault((disk["mount"], disk["device"]), [])
                if runs and runs[-1][1] == slot:
                    runs[-1][1] = slot + 1
                else:
                    runs.append([slot, slot + 1])
            group = index // width
            if group == bucket:
                points[-1] = point
            else:
                points.append(point)
            bucket = group
    windows = []
    for (mount, device), runs in sorted(disk_runs.items()):
        missing, cursor = [], first
        for start, stop in runs:
            if cursor < start:
                missing.append([cursor*MINUTE, start*MINUTE])
            cursor = stop
        if cursor < end:
            missing.append([cursor*MINUTE, end*MINUTE])
        windows.append({"mount":mount, "device":device, "missing":missing})
    return {"diskWindows":windows, "configured":db is not None, "end":end*MINUTE, "coverage":"".join(coverage),
            "step":width*MINUTE, "points":points, "lastSuccess":points[-1] if points else None}


def import_legacy(db, points, now):
    # Existing native records always take precedence over local pre-upgrade samples.
    rows = []
    for point in points:
        at = point["at"]
        if type(at) is not int or not now//MINUTE-WEEK < at//MINUTE <= now//MINUTE:
            continue
        if not all(isinstance(point.get(key), dict) for key in ("memory","disk","swap","network")):
            raise ValueError("invalid legacy sample")
        rows.append((at//MINUTE,compact(point)))
    db.executemany("INSERT OR IGNORE INTO samples VALUES(?,?)",rows)
    # Preserve both observed values during the handover. Charts use the native sample.
    db.executemany("""INSERT OR REPLACE INTO legacy_overlap(minute,payload)
                      SELECT minute,? FROM samples WHERE minute=? AND payload<>?""",
                   ((payload,minute,payload) for minute,payload in rows))
    for minute,payload in rows:
        verified = db.execute("""SELECT 1 FROM samples WHERE minute=? AND payload=?
                                 UNION ALL SELECT 1 FROM legacy_overlap WHERE minute=? AND payload=?""",
                              (minute,payload,minute,payload)).fetchone()
        if not verified:
            raise ValueError("legacy archive verification failed")
    return len(rows)


def main(args):
    os.umask(0o077)
    database = DB
    read_archive = args and args[0] in ("read","import-legacy")
    if args == ["user-record"] or (read_archive and not SYSTEM_AGENT.is_file() and not DB.is_file()):
        database = Path.home()/".local/share/remote-monitor/collector/history.sqlite3"
    if args == ["user-record"]:
        args = ["record"]
    now = time.time_ns() // 1_000_000
    if len(args) == 2 and args[0] == "read" and args[1] in ("1","24","168"):
        if database.exists():
            with closing(sqlite3.connect(database.as_uri()+"?mode=ro", uri=True, timeout=5)) as db:
                db.execute("BEGIN")
                result = history(db, int(args[1]), now)
        else:
            result = history(None, int(args[1]), now)
        print(compact(result))
    elif args == ["live"]:
        before = read_counters()
        time.sleep(1)
        sample, after = snapshot(time.time_ns() // 1_000_000)
        sample["cpu"], sample["network"] = interval_rates(before, after)
        print(compact(sample))
    elif args == ["record"]:
        sample, counters = snapshot(now)
        with closing(sqlite3.connect(database, timeout=8)) as db, db:
            db.executescript(SCHEMA)
            record(db, now, sample, counters)
    elif args == ["import-legacy"]:
        with closing(sqlite3.connect(database.as_uri()+"?mode=rw", uri=True, timeout=8)) as db, db:
            count = import_legacy(db, json.load(sys.stdin), now)
        print(count)
    else:
        raise SystemExit("usage: agent.py live | record | user-record | read 1|24|168 | import-legacy")


if __name__ == "__main__":
    main(sys.argv[1:])
