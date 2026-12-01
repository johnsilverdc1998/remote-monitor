import { execFile } from 'node:child_process';
import { script } from './probe.mjs';
import { defaultConfig, discover, safeAlias } from './hosts.mjs';
import { parseSample } from './metrics.mjs';

const options = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no',
  'ClearAllForwardings=yes', 'ForwardAgent=no', 'ForwardX11=no', 'Tunnel=no', 'ControlPath=none',
  'ControlMaster=no', 'PermitLocalCommand=no', 'RemoteCommand=none', 'RequestTTY=no',
  'ForkAfterAuthentication=no', 'StdinNull=no', 'SessionType=default', 'ConnectionAttempts=1',
  'ConnectTimeout=6', 'ServerAliveInterval=3', 'ServerAliveCountMax=1'];

function connectionError(error, diagnostic) {
  if (error.code === 'ENOENT') return new Error('Local OpenSSH client not found.');
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new Error('Remote output exceeds the size limit.');
  if (/host key verification failed|host identification has changed/i.test(diagnostic))
    return new Error('The host key is unknown or has changed. Verify its fingerprint before connecting.');
  if (/permission denied|sign_and_send_pubkey|authentication failed|too many authentication failures/i.test(diagnostic))
    return new Error('SSH authentication failed. Check your key, ssh-agent and account privileges.');
  if (error.killed || (error.code === 255 && /timed out|timeout, server .* not responding/i.test(diagnostic)))
    return new Error('SSH connection or probe timed out.');
  if (error.code === 255 && /connection (?:reset|refused|closed by)|broken pipe|no route to host|network is unreachable|temporary failure in name resolution/i.test(diagnostic))
    return new Error('SSH disconnected or the host is temporarily unreachable.');
  if (error.code === 65) return new Error('This probe requires a Linux target with /proc.');
  if (error.code === 73) return new Error('The remote panel needs Node.js 22 or later on the remote PATH.');
  if (error.code === 75) return new Error('Remote archiving requires Python 3 with SQLite on the selected host.');
  if (error.code === 74) return new Error('The remote panel needs Codex installed for this SSH account.');
  return new Error('SSH probe failed. Check connectivity, SSH configuration and remote utilities.');
}

export function runSSH(host, configFile, program, {timeout=12_000, maxBuffer=128*1024} = {}) {
  const args = configFile ? ['-F', configFile] : [];
  for (const value of options) args.push('-o', value);
  args.push('-T', '--', host, 'sh -s');
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', args, {timeout, killSignal: 'SIGKILL', maxBuffer,
      windowsHide: true, env: {...process.env, LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never'}},
    (error, stdout, stderr) => {
      if (error) return reject(connectionError(error, stderr));
      resolve(stdout);
    });
    // ssh can exit (for example on an unknown key) before it accepts stdin.
    child.stdin.on('error', () => {});
    child.stdin.end(program);
  });
}

export async function probe(host, configFile, program = script) {
  return parseSample(await runSSH(host, configFile, program));
}

export async function savedHosts(configFile) {
  try { return await discover(configFile || defaultConfig); }
  catch { throw new Error('Could not read the SSH configuration. Check permissions, Include directives and file size.'); }
}

export function createMonitor({configFile = process.env.REMOTE_MONITOR_SSH_CONFIG, collect = probe,
  listHosts = savedHosts, readHistory, ensureCollector} = {}) {
  const pending = new Map();
  const recent = new Map();
  const hosts = () => listHosts(configFile);
  async function request(host, key, load, cache = true) {
    if (!safeAlias.test(host) || !(await hosts()).includes(host)) throw new Error('Choose a saved SSH host alias.');
    const now = Date.now();
    for (const [alias, entry] of recent) if (now >= entry.until) recent.delete(alias);
    if (recent.has(key)) {
      const entry = recent.get(key);
      if (entry.error) throw entry.error;
      return entry.value;
    }
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 3) throw new Error('Three probes are already running. Try again shortly.');
    const task = load().then(value => {
      if (cache) recent.set(key, {value, until: Date.now()+4000});
      return value;
    }, error => {
      if (cache) recent.set(key, {error, until: Date.now()+5000});
      throw error;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  return {hosts, ensure:host => request(host, host+'/collector', () => ensureCollector(host,configFile), false),
    sample: host => request(host, host, () => collect(host, configFile)),
    history: (host, hours) => request(host, host + '/' + hours, () => readHistory(host, configFile, hours))};
}
