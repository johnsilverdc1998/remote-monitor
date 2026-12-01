"""Install or start the archive timer on the selected Linux host."""
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SOURCE = Path(__file__).resolve().parent
SYSTEMD_RUNTIME = Path("/run/systemd/system")
SYSTEM_AGENT = Path("/usr/local/lib/remote-monitor-archive/agent.py")
SYSTEM_DB = Path("/var/lib/remote-monitor-archive/history.sqlite3")
USER_ROOT = Path.home()/".local/share/remote-monitor/collector"
USER_UNITS = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home()/".config")/"systemd/user"
TIMER = "remote-monitor-archive.timer"
SERVICE = "remote-monitor-archive.service"
USER_SERVICE = """[Unit]
Description=Record local Linux metrics for Remote Monitor
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I "%h/.local/share/remote-monitor/collector/agent.py" user-record
UMask=0077
NoNewPrivileges=yes
TimeoutStartSec=25s
"""
USER_TIMER = """[Unit]
Description=Archive local Linux metrics every minute for Remote Monitor
[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=1s
[Install]
WantedBy=timers.target
"""


class SetupError(Exception):
    pass


def run(*args, timeout=12, env=None):
    return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          errors="replace", timeout=timeout, env=env)


def ctl(scope, *args):
    prefix = ["systemctl", "--no-ask-password"]
    if scope == "user":
        prefix.append("--user")
    return run(*prefix, *args, timeout=30 if args[0] in ("start","enable") else 12)


def change(scope, *args):
    result = ctl(scope, *args)
    if result.returncode and scope == "system" and os.getuid() and shutil.which("sudo"):
        result = run("sudo", "-n", "--", "systemctl", "--no-ask-password", *args, timeout=30)
    if result.returncode:
        raise SetupError("Could not start the remote "+scope+" collector. Check permissions and the journal for "+SERVICE+".")


def properties(scope, name, *keys):
    args = [option for key in keys for option in ("-p",key)]
    result = ctl(scope, "show", name, *args)
    return dict(line.split("=",1) for line in result.stdout.splitlines() if "=" in line)


def publish(path, data):
    if path.is_file() and path.read_bytes() == data:
        return False
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(data)
            tmp.flush()
            os.replace(tmp.name, path)
        finally:
            if os.path.exists(tmp.name):
                os.unlink(tmp.name)
    return True


def ensure_active(scope, database, previously_installed):
    timer = properties(scope, TIMER, "UnitFileState", "ActiveState")
    enabled = timer.get("UnitFileState") == "enabled"
    active = timer.get("ActiveState") == "active"
    if not enabled:
        change(scope, "enable", "--now", TIMER)
    elif not active:
        change(scope, "start", TIMER)
    service = properties(scope, SERVICE, "LoadState", "Result")
    if service.get("LoadState") != "loaded":
        raise SetupError("The collector service unit is unavailable. Check "+SERVICE+" on the remote host.")
    failed = service.get("Result") != "success"
    if not (enabled and active) or failed or not database.is_file():
        change(scope, "start", SERVICE)
        state = "started" if previously_installed else "installed"
    else:
        state = "running" if previously_installed else "installed"
    if not database.is_file() or not os.access(database, os.R_OK):
        raise SetupError("The collector archive is unavailable to this SSH account. Check the service owner and journal.")
    final = properties(scope, TIMER, "UnitFileState", "ActiveState") if state != "running" else timer
    if final.get("UnitFileState") != "enabled" or final.get("ActiveState") != "active":
        raise SetupError("The remote timer did not become active and enabled.")
    return {"scope":scope, "state":state}


def install_system():
    with tempfile.TemporaryDirectory() as stage:
        shutil.copyfile(SOURCE/"agent.py", Path(stage)/"agent.py")
        result = run("/bin/sh", str(SOURCE/"setup-archive.sh"), env={**os.environ,"stage":stage}, timeout=40)
    if result.returncode:
        raise SetupError("System collector setup needs root or noninteractive sudo. An administrator can install it with manage.cjs install.")
    return ensure_active("system", SYSTEM_DB, False)


def persistent_user_manager():
    uid = str(os.getuid())
    def lingering():
        return run("loginctl","show-user",uid,"-p","Linger","--value").stdout.strip() == "yes"
    if not shutil.which("loginctl"):
        return False
    if not lingering():
        result = run("loginctl","--no-ask-password","enable-linger",uid)
        if result.returncode and shutil.which("sudo"):
            result = run("sudo","-n","--","loginctl","--no-ask-password","enable-linger",uid)
        if result.returncode or not lingering():
            return False
    # logind may still be starting the user manager after enabling linger.
    for delay in (0, 0.2, 0.5, 1):
        if delay:
            time.sleep(delay)
        if ctl("user","show","-p","Version","--value").returncode == 0:
            return True
    return False


def ensure(manual=False):
    if not SYSTEMD_RUNTIME.is_dir() or not shutil.which("systemctl"):
        raise SetupError("Remote archiving requires Linux with systemd.")
    timer = properties("system", TIMER, "LoadState")
    system_present = SYSTEM_AGENT.exists() or timer.get("LoadState") in ("loaded","masked") or SYSTEM_DB.is_file()
    if system_present:
        if timer.get("LoadState") == "masked":
            raise SetupError("The remote system collector timer is masked. Ask the host administrator to unmask it.")
        if manual or not SYSTEM_AGENT.is_file() or timer.get("LoadState") == "not-found":
            return install_system()
        return ensure_active("system", SYSTEM_DB, True)
    existing = (USER_ROOT/"agent.py").is_file() or (USER_ROOT/"history.sqlite3").is_file()
    if not existing and (manual or os.getuid() == 0):
        return install_system()
    if not persistent_user_manager():
        if not existing and shutil.which("sudo"):
            try:
                return install_system()
            except SetupError:
                pass
        raise SetupError("Offline collection needs a persistent systemd user manager. Ask an administrator to enable linger for this SSH account or install the system collector.")
    if any(p.is_symlink() and p.resolve() == Path("/dev/null") for p in (USER_UNITS/TIMER,USER_UNITS/SERVICE)):
        raise SetupError("The user collector is masked. Unmask its systemd units to resume collection.")
    agent_changed = publish(USER_ROOT/"agent.py", (SOURCE/"agent.py").read_bytes())
    service_changed = publish(USER_UNITS/SERVICE, USER_SERVICE.encode())
    timer_changed = publish(USER_UNITS/TIMER, USER_TIMER.encode())
    if service_changed or timer_changed or "yes" in ctl("user","show",TIMER,SERVICE,"-p","NeedDaemonReload","--value").stdout.split():
        change("user", "daemon-reload")
    return ensure_active("user", USER_ROOT/"history.sqlite3", existing and not agent_changed)


def main():
    os.umask(0o077)
    try:
        import sqlite3
    except ImportError as exc:
        raise SetupError("Remote archiving requires Python 3 with SQLite support.") from exc
    os.environ["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"
    os.environ["LC_ALL"] = "C"
    os.environ.setdefault("XDG_RUNTIME_DIR", "/run/user/"+str(os.getuid()))
    # Serialize simultaneous sidebar opens, including separate SSH connections.
    lock_dir = Path.home()/".local/share/remote-monitor"
    lock_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (lock_dir/".collector.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return ensure(sys.argv[1:] == ["--manual"])


if __name__ == "__main__":
    try:
        reply = main()
    except SetupError as exc:
        reply = {"error":str(exc)}
    except PermissionError:
        reply = {"error":"This SSH account cannot access the collector files. Check the archive owner and its directory permissions."}
    except (OSError, subprocess.SubprocessError):
        reply = {"error":"Remote collector setup failed. Check systemd, Python SQLite support and this SSH account's archive permissions."}
    print(json.dumps(reply))
