"""Check a local plugin with the app server shipped in Linux ChatGPT Desktop."""
import json
import signal
import subprocess
import sys


def verify(cli):
    with subprocess.Popen([cli, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True) as server:
        def send(message):
            server.stdin.write(json.dumps(message) + "\n")
            server.stdin.flush()

        def call(index, method, params):
            send({"id":index, "method":method, "params":params})
            for line in server.stdout:
                packet = json.loads(line)
                if packet.get("id") == index:
                    if "error" in packet:
                        raise ValueError(f"{method} failed: {packet['error'].get('message', 'RPC error')}")
                    return packet["result"]
            raise ValueError("Desktop's app server exited during " + method)

        try:
            call(1, "initialize", {"clientInfo":{"name":"remote-monitor-check","title":"Remote Monitor","version":"1.0.0"},
                                   "capabilities":{"experimentalApi":True}})
            send({"method":"initialized","params":{}})
            cursor = None
            index = 2
            while True:
                args = {"limit":100, "detail":"full"}
                if cursor:
                    args["cursor"] = cursor
                page = call(index, "mcpServerStatus/list", args)
                row = next((entry for entry in page["data"] if entry.get("pluginId") == "remote-monitor@local-ssh-tools"),None)
                index += 1
                cursor = page.get("nextCursor")
                if row or not cursor:
                    break
            if not row:
                raise ValueError("Desktop did not discover the installed Remote Monitor server for this account.")
            if row.get("toolsError"):
                raise ValueError("Desktop could not start Remote Monitor: " + str(row["toolsError"]))
            tool = next((t for t in row["tools"].values() if t.get("name") == "open_monitor"),{})
            meta = tool.get("_meta", {})
            locations = {e["type"] for e in meta.get("openai/ui", {}).get("entrypoints", [])}
            if tool.get("title") != "Remote Monitor" or "thread" not in locations or tool["inputSchema"].get("required"):
                raise ValueError("Desktop did not discover the Remote Monitor panel entry. Refresh the installed copy.")
            thread = call(index, "thread/start", {"ephemeral":True})["thread"]["id"]
            # Desktop discovers the tool on the host, then reads its widget through the conversation.
            resource = call(index+1, "mcpServer/resource/read",
                            {"threadId":thread,"server":row["name"],"uri":meta["ui"]["resourceUri"]})
            if not any('<html lang="en">' in c.get("text","") and c.get("mimeType") == "text/html;profile=mcp-app"
                       for c in resource.get("contents", [])):
                raise ValueError("Desktop could not load the English dashboard resource.")
            print("Desktop discovered the panel on the host and loaded its English dashboard through a conversation.")
        finally:
            server.terminate()
            try:
                server.wait(timeout=4)
            except subprocess.TimeoutExpired:
                server.kill()


if __name__ == "__main__":
    def timeout(signum, frame):
        raise TimeoutError("Desktop discovery timed out.")
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(60)
    try:
        verify(sys.argv[1] if len(sys.argv)>1 else "/usr/lib/chatgpt/resources/codex")
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
