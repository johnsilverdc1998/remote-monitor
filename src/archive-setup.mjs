import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {runSSH} from './collector.mjs';

const exec = promisify(execFile);
const timeout = 50_000;
function receipt(output) {
  let data;
  try { data = JSON.parse(output); } catch { throw Error('The remote collector did not confirm startup.'); }
  if (typeof data?.error === 'string') throw Error(data.error);
  if (!['system','user'].includes(data?.scope) || !['running','installed','started'].includes(data.state))
    throw Error('The remote collector returned an invalid startup status.');
  return data;
}

export async function ensureCurrentHost(directory) {
  let result;
  try {
    result = await exec('/usr/bin/python3',['-I',path.join(directory,'ensure-collector.py')],{timeout,maxBuffer:16*1024});
  } catch { throw Error('Could not start remote collector setup. Check Python 3 and SQLite on the SSH host.'); }
  return receipt(result.stdout);
}

export function archiveSetupProgram(asset,manual = false) {
  let program = 'set -eu\numask 077\nstage=$(mktemp -d)\ntrap \'rm -r -- "$stage"\' EXIT\n';
  for (const file of ['agent.py','setup-archive.sh','ensure-collector.py']) {
    program += 'base64 -d > "$stage/'+file+'" <<\'ASSET\'\n'+Buffer.from(asset(file)).toString('base64')+'\nASSET\n';
  }
  return program+'[ -x /usr/bin/python3 ] || exit 75\n/usr/bin/python3 -I "$stage/ensure-collector.py"'+(manual ? ' --manual' : '')+'\n';
}

export async function ensureOverSSH(host,config,program) {
  return receipt(await runSSH(host,config,program,{timeout}));
}
