import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {runSSH, savedHosts} from './collector.mjs';
import {archiveSetupProgram,ensureOverSSH} from './archive-setup.mjs';
import {safeAlias} from './hosts.mjs';

const configFile = process.env.REMOTE_MONITOR_SSH_CONFIG;
const asset = name => readFileSync(path.join(__dirname, name), 'utf8');
const encode = value => Buffer.from(value).toString('base64');
const legacyReader = `import json, os, sqlite3, sys, time
from pathlib import Path
db = Path(os.getenv("XDG_STATE_HOME") or Path.home()/".local/state")/"remote-monitor/history.sqlite3"
if not db.is_file():
    print("[]")
else:
    conn = sqlite3.connect(db.as_uri()+"?mode=ro", uri=True)
    cutoff = int(time.time()*1000) - 7*86400000
    rows = conn.execute("SELECT payload FROM samples WHERE host=? AND at>=? AND payload IS NOT NULL ORDER BY minute",(sys.argv[1],cutoff))
    print("["+",".join(p for (p,) in rows)+"]")
    conn.close()`;

async function main() {
  const [action,...targets] = process.argv.slice(2);
  const saved = await savedHosts(configFile);
  if (action === '--list') return console.log(JSON.stringify(saved));
  if (!['install','install-panel','import-legacy'].includes(action) || !targets.length)
    throw Error('Usage: node manage.cjs install|install-panel|import-legacy SSH_ALIAS [...]');
  if (!targets.every(host => safeAlias.test(host) && saved.includes(host))) throw Error('Choose a saved SSH host alias.');
  let failures = 0;
  for (const [index,host] of [...new Set(targets)].entries()) {
    try {
      let program;
      if (action === 'install-panel') {
        const files = ['ensure-collector.py','setup-archive.sh','install-panel.py','refresh-panel.cjs','server.cjs','dashboard.html','agent.py','monitor.svg',
          'THIRD_PARTY_NOTICES.txt','.codex-plugin/plugin.json','assets'];
        const archive = execFileSync('tar',['-czf','-','-C',__dirname,...files],{maxBuffer:4*1024*1024});
        program = `set -eu
umask 077
stage=$(mktemp -d)
trap 'rm -r -- "$stage"' EXIT
base64 -d > "$stage/panel.tar.gz" <<'PANEL'
${encode(archive)}
PANEL
tar -xzf "$stage/panel.tar.gz" -C "$stage" --no-same-owner
/usr/bin/python3 -I "$stage/install-panel.py"
`;
      } else if (action === 'install') {
        await ensureOverSSH(host,configFile,archiveSetupProgram(asset,true));
        console.log('Host '+(index+1)+' · Remote archive timer enabled');
        continue;
      } else {
        const json = execFileSync('python3',['-I','-c',legacyReader,host],{maxBuffer:16*1024*1024,encoding:'utf8'});
        // The payload contains only this host's previously recorded metrics.
        program = `agent=/usr/local/lib/remote-monitor-archive/agent.py
[ -f "$agent" ] || agent="$HOME/.local/share/remote-monitor/collector/agent.py"
exec /usr/bin/python3 -I "$agent" import-legacy <<'SAMPLES'
${json.trim()}
SAMPLES
`;
      }
      const receipt = await runSSH(host,configFile,program,{timeout:action === 'install-panel' ? 150_000 : 60_000});
      if (action === 'import-legacy' && !/^\d+$/.test(receipt.trim())) throw Error('The remote archive did not confirm the import.');
      const panelStatus = receipt.trim()==='active' ? 'SSH conversation panel installed and refreshed in the running app server'
        : receipt.trim()==='deferred' ? 'SSH conversation panel installed. Open a new conversation in the SSH project to load it.'
        : 'SSH conversation panel installed';
      const status = {'install-panel':panelStatus,
        'import-legacy':receipt.trim()+' legacy samples verified'};
      console.log('Host '+(index+1)+' · '+status[action]);
    } catch (error) {
      failures++;
      console.error('Host '+(index+1)+' · '+action+' failed. '+error.message);
    }
  }
  if (failures) process.exitCode=1;
}
main().catch(error => { console.error(error.message); process.exitCode=1; });
