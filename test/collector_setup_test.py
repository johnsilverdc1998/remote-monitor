import importlib.util
import tempfile
import unittest
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import patch

package = Path(__file__).resolve().parents[1]/"plugins/remote-monitor"
spec = importlib.util.spec_from_file_location("setup", package/"ensure-collector.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
persistent_user_manager = setup.persistent_user_manager


class CollectorSetupTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.user = root/"user"
        self.system = root/"system.db"
        self.system_agent = root/"system-agent.py"
        self.units = root/"units"
        self.units.mkdir()
        self.patch(setup, "USER_ROOT", self.user)
        self.patch(setup, "USER_UNITS", self.units)
        self.patch(setup, "SYSTEM_DB", self.system)
        self.patch(setup, "SYSTEM_AGENT", self.system_agent)
        self.patch(setup, "SYSTEMD_RUNTIME", root)
        self.patch(setup.os, "getuid", lambda: 1001)
        self.patch(setup.shutil, "which", lambda name: None if name == "sudo" else name)
        self.linger = self.patch(setup, "persistent_user_manager", return_value=True)
        self.system_install = self.patch(setup, "install_system", side_effect=AssertionError("unexpected system install"))
        self.patch(setup, "properties", side_effect=self.properties)
        self.patch(setup, "ctl", return_value=type("Result",(),{"stdout":"no"})())
        self.changes = self.patch(setup, "change", side_effect=self.change)
        self.enabled = self.active = False
        self.failed = False

    def patch(self, owner, name, *args, **kwargs):
        obj = patch.object(owner, name, *args, **kwargs)
        self.addCleanup(obj.stop)
        return obj.start()

    def properties(self, scope, name, *keys):
        loaded = scope == "user" or self.system_agent.exists()
        if name == setup.SERVICE:
            return {"LoadState":"loaded","Result":"exit-code" if self.failed else "success"}
        return {"LoadState":"loaded" if loaded else "not-found","UnitFileState":"enabled" if self.enabled else "disabled",
                "ActiveState":"active" if self.active else "inactive"}

    def change(self, scope, action, *args):
        if action == "enable":
            self.enabled = self.active = True
        if action == "start" and setup.TIMER in args:
            self.active = True
        if action == "start" and setup.SERVICE in args:
            db = self.system if scope == "system" else self.user/"history.sqlite3"
            db.touch(exist_ok=True)
            self.failed = False

    def test_first_open_reopen_and_stopped_timer(self):
        self.assertEqual(setup.ensure(), {"state":"installed","scope":"user"})
        self.assertEqual((self.user/"agent.py").read_bytes(),(package/"agent.py").read_bytes())
        self.assertTrue((self.units/setup.TIMER).exists())
        self.changes.reset_mock()
        self.assertEqual(setup.ensure(), {"state":"running","scope":"user"})
        self.changes.assert_not_called()
        self.active = False
        self.assertEqual(setup.ensure()["state"], "started")
        self.changes.assert_any_call("user","start",setup.TIMER)
        self.assertTrue(self.enabled and self.active)

    def test_existing_system_collector_preserves_data_and_recovers_failure(self):
        self.system_agent.touch()
        self.system.write_bytes(b"existing history")
        self.assertEqual(setup.ensure(), {"state":"started","scope":"system"})
        self.changes.reset_mock()
        self.assertEqual(setup.ensure()["state"], "running")
        self.changes.assert_not_called()
        self.failed = True
        self.assertEqual(setup.ensure()["state"], "started")
        self.assertEqual(self.system.read_bytes(),b"existing history")
        self.linger.assert_not_called()
        self.assertFalse(self.user.exists())

    def test_enabling_linger_targets_only_the_current_account(self):
        enabled = False
        def run(*args):
            nonlocal enabled
            if "show-user" in args:
                return SimpleNamespace(stdout="yes" if enabled else "no",returncode=0)
            self.assertEqual(args[-2:],("enable-linger","1001"))
            enabled = args[0] == "sudo"
            return SimpleNamespace(stdout="",returncode=0 if enabled else 1)
        self.patch(setup.shutil, "which", lambda name: name)
        self.patch(setup, "run", side_effect=run)
        setup.ctl.return_value = SimpleNamespace(returncode=0)
        self.assertTrue(persistent_user_manager())
        self.assertTrue(enabled)

    def test_no_persistence_no_partial_install_and_no_success(self):
        self.linger.return_value = False
        with self.assertRaisesRegex(setup.SetupError, "enable linger"):
            setup.ensure()
        self.assertFalse(self.user.exists())
        self.changes.assert_not_called()
