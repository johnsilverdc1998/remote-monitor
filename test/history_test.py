import importlib.util
import json
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from pathlib import Path

plugin = Path(__file__).resolve().parents[1]/"plugins"/"remote-monitor"
spec = importlib.util.spec_from_file_location("agent", plugin/"agent.py")
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)
M = agent.MINUTE


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name)/"archive.db"
        self.db = sqlite3.connect(self.file)
        self.db.executescript(agent.SCHEMA)
        self.addCleanup(self.db.close)
        self.start = 30_000*M

    def record(self, index, boot="A", name="eth0", rx=None):
        at = self.start + index*M
        cap = {"total":100,"used":50,"percent":50}
        counters = {"boot":boot,"time":3000+index*60,"cpu":[100+index*25,0,0,500+index*75,0,0,0,0],
                    "network":{name:[2**62+60*index if rx is None else rx, 2**62+index*120]}}
        with self.db:
            agent.record(self.db,at,{"at":at,"memory":cap,"swap":cap,"disk":cap},counters)

    def test_archive_survives_no_readers_and_restart(self):
        for i in (0,1,2,3):
            self.record(i)
        self.db.close()
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)
        self.record(3, boot="ignored")
        self.record(4)
        result = agent.history(self.db,1,self.start+4*M)
        self.assertEqual(result["coverage"],"4"*55+"30000")
        self.assertEqual(len(result["points"]),5)
        self.assertEqual(result["lastSuccess"]["network"],{"rx":1,"tx":2})
        self.assertEqual(result["lastSuccess"]["cpu"],25)

    def test_gaps_partial_missing_and_unfinished_minute(self):
        for i in (0,1,4): self.record(i)
        self.record(5,boot="B")
        self.record(6,boot="B",name="eth1")
        self.record(7,boot="B",name="eth1",rx=2)
        h = agent.history(self.db,1,self.start+9*M+30_000)
        self.assertEqual(h["end"],self.start+9*M)
        self.assertTrue(h["coverage"].endswith("304433224"))
        for hours in (24,168):
            h = agent.history(self.db,hours,self.start+9*M)
            self.assertTrue(h["coverage"].endswith("304433224"))
            self.assertEqual(len(h["coverage"]),hours*60)
            self.assertLessEqual(len(h["points"]),120)
        self.assertEqual(agent.history(None,1,self.start)["coverage"],"4"*60)

    def test_retention_import_is_idempotent_and_native_samples_win(self):
        self.record(0)
        self.record(1)
        self.record(agent.WEEK)
        now = self.start+agent.WEEK*M
        base = agent.history(self.db,1,now)["lastSuccess"]
        incoming = [{**base,"cpu":99,"at":at} for at in (self.start,now-M,now)]
        for _ in range(2):
            with self.db: agent.import_legacy(self.db,incoming,now)
        rows = self.db.execute("SELECT minute,payload FROM samples ORDER BY minute").fetchall()
        self.assertEqual(len(rows),3)
        self.assertEqual(json.loads(rows[-2][1])["cpu"],99)
        self.assertIsNone(json.loads(rows[-1][1])["cpu"])
        overlap = self.db.execute("SELECT minute,payload FROM legacy_overlap").fetchall()
        self.assertEqual([(m,json.loads(p)["cpu"]) for m,p in overlap],[(now//M,99)])
        self.assertEqual(rows[0][0],self.start//M+1)

    def test_local_disks_and_bind_mounts(self):
        mounts = r"""1 0 8:1 / / rw - ext4 /dev/vda1 rw
2 0 8:2 / /mnt/data\040pool rw - ext4 /dev/vdb1 rw
3 0 8:2 /sub /bind rw - ext4 /dev/vdb1 rw
4 0 0:4 / /run rw - tmpfs tmpfs rw
5 0 0:5 / /share rw - nfs server:/export rw
6 0 7:1 / /snap ro - squashfs /dev/loop1 ro
7 0 8:3 / /broken rw - ext4 /dev/vdc1 rw"""
        def stat(mount):
            if mount == "/broken":
                raise PermissionError()
            return SimpleNamespace(f_frsize=1024,f_bsize=1024,f_blocks=100,f_bfree=60,f_bavail=50)
        disks = agent.mounted_disks(mounts.splitlines(),stat)
        self.assertEqual([(d["mount"],d["device"]) for d in disks],[("/","/dev/vda1"),("/mnt/data pool","/dev/vdb1")])
        self.assertEqual(disks[-1]["percent"],45)

    def test_per_disk_gaps_include_legacy_minutes_and_unmounts(self):
        for i in range(60):
            self.record(i)
            if i in (12,13,15):
                payload = json.loads(self.db.execute("SELECT payload FROM samples WHERE minute=?", (self.start//M+i,)).fetchone()[0])
                payload["disks"] = [{"mount":"/vol","device":"test-volume",**payload["disk"]}]
                with self.db:
                    self.db.execute("UPDATE samples SET payload=? WHERE minute=?",(json.dumps(payload),self.start//M+i))
        result = agent.history(self.db,1,self.start+59*M)
        self.assertEqual(result["diskWindows"],[{"mount":"/vol","device":"test-volume","missing":[
            [self.start,self.start+12*M],[self.start+14*M,self.start+15*M],[self.start+16*M,self.start+60*M]]}])
        long_view = agent.history(self.db,168,self.start+59*M)
        self.assertEqual(long_view["diskWindows"][0]["missing"][-2:],result["diskWindows"][0]["missing"][-2:])

    def test_native_snapshot(self):
        point, counters = agent.snapshot(self.start)
        self.assertGreater(point["memory"]["total"],0)
        self.assertGreater(point["disk"]["total"],0)
        self.assertEqual(len(counters["cpu"]),8)
        self.assertNotIn("lo",counters["network"])
