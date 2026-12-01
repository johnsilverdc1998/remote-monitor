import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {ensureCurrentHost} from './archive-setup.mjs';
import {createMonitor} from './collector.mjs';
import {parseHistory} from './history.mjs';
import {parseSample} from './metrics.mjs';

// The SSH project's app server starts this process on the monitored machine.
// The selector is internal. Tools in this mode do not accept a host argument.
export const currentHostKey = 'current';
const exec = promisify(execFile);

export function currentHostMonitor(pluginDir) {
  return createMonitor({
    ensureCollector: () => ensureCurrentHost(pluginDir),
    listHosts: async () => [currentHostKey],
    collect: async () => {
      let output;
      try {
        const result = await exec('/usr/bin/python3', ['-I',path.join(pluginDir,'agent.py'),'live'], {timeout:12_000, maxBuffer:128*1024, killSignal:'SIGKILL'});
        output = result.stdout;
      } catch { throw new Error('Could not read the current SSH host metrics.'); }
      return parseSample(output);
    },
    readHistory: async (_host, _configFile, hours) => {
      let output;
      try {
        const result = await exec('/usr/bin/python3', ['-I', path.join(pluginDir,'agent.py'),'read',String(hours)],
          {timeout:15_000, maxBuffer:4*1024*1024, killSignal:'SIGKILL'});
        output = result.stdout;
      } catch { throw new Error('Could not read the archive with this remote SSH account.'); }
      return parseHistory(output,hours);
    }
  });
}
