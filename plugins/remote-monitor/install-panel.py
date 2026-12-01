"""Install the SSH conversation panel under the current remote account."""
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

MARKET = "remote-monitor-ssh"
PLUGIN = "remote-monitor"
ROOT = Path.home()/".local/share/remote-monitor/ssh-panel"


def install():
    os.umask(0o077)
    src = Path(__file__).resolve().parent
    node = shutil.which("node")
    if not node or int(subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"])) < 22:
        sys.exit(73)
    cli = shutil.which("codex") or next((str(p) for p in (
        Path.home()/".local/bin/codex", Path.home()/".codex/packages/standalone/current/bin/codex"
    ) if os.access(p, os.X_OK)), None)
    if not cli:
        sys.exit(74)
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (ROOT/".install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with tempfile.TemporaryDirectory(dir=ROOT) as temp:
            stage = Path(temp)
            package = stage/"plugins"/PLUGIN
            package.mkdir(parents=True)
            for name in ["server.cjs", "dashboard.html", "monitor.svg", "agent.py", "ensure-collector.py", "setup-archive.sh", "THIRD_PARTY_NOTICES.txt"]:
                shutil.copyfile(src/name, package/name)
            shutil.copytree(src/"assets", package/"assets")
            shutil.copytree(src/".codex-plugin", package/".codex-plugin")
            # Codex can reuse an existing stdio process when its launch settings match.
            digest = hashlib.sha256()
            for name in ("server.cjs","dashboard.html","agent.py","ensure-collector.py","setup-archive.sh"):
                digest.update(hashlib.sha256((package/name).read_bytes()).digest())
            args = ["./server.cjs","--current-host","--build="+digest.hexdigest()[:16]]
            mcp = {"mcpServers":{PLUGIN:{"command":node, "args":args, "cwd":"."}}}
            (package/".mcp.json").write_text(json.dumps(mcp,indent=2)+"\n")
            catalog = stage/".agents/plugins/marketplace.json"
            catalog.parent.mkdir(parents=True)
            catalog.write_text(json.dumps({"name":MARKET, "interface":{"displayName":"SSH Host Panels"},
                "plugins":[{"name":PLUGIN, "source":{"source":"local","path":"./plugins/"+PLUGIN},
                            "policy":{"installation":"AVAILABLE","authentication":"ON_INSTALL"},
                            "category":"Developer Tools"}]},indent=2)+"\n")
            for file in stage.rglob("*"):
                if file.is_file():
                    dest = ROOT/file.relative_to(stage)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(file, dest)
        subprocess.run([cli,"plugin","marketplace","add",str(ROOT),"--json"],check=True,stdout=subprocess.DEVNULL)
        home = Path(os.getenv("CODEX_HOME") or Path.home()/".codex")
        socket = home/"app-server-control/app-server-control.sock"
        running = socket.is_socket()
        if running:
            try:
                result = subprocess.run([node,str(src/"refresh-panel.cjs"),str(socket),
                                         str(ROOT/".agents/plugins/marketplace.json")],timeout=65)
                if result.returncode == 0:
                    print("active")
                    return
            except subprocess.TimeoutExpired:
                pass
        subprocess.run([cli,"plugin","add",PLUGIN+"@"+MARKET,"--json"],check=True,stdout=subprocess.DEVNULL)
        print("deferred" if running else "installed")


if __name__ == "__main__":
    install()
