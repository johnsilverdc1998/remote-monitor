import {z} from 'zod';
import {runSSH} from './collector.mjs';

import {number,diskIdentity,sampleSchema} from './sample-schema.mjs';

const archive = z.object({configured:z.boolean(), end:number.int(), step:number.int().positive(),
  coverage:z.string().regex(/^[0-4]*$/), diskWindows:z.array(z.object({...diskIdentity,missing:z.array(z.tuple([number.int(),number.int()]))})).optional(),
  points:z.array(sampleSchema).max(121), lastSuccess:sampleSchema.nullable()});

export async function readHistory(host, configFile, hours) {
  if (![1,24,168].includes(hours)) throw new Error('Invalid history range.');
  const program = `agent=/usr/local/lib/remote-monitor-archive/agent.py
[ -f "$agent" ] || agent="$HOME/.local/share/remote-monitor/collector/agent.py"
if [ -f "$agent" ]; then exec /usr/bin/python3 -I "$agent" read ${hours}; fi
echo unconfigured
`;
  const raw = await runSSH(host, configFile, program, {timeout:15_000, maxBuffer:4*1024*1024});
  if (raw.trim() === 'unconfigured') {
    return {configured:false, points:[], lastSuccess:null, end:Date.now(), step:60_000, coverage:''};
  }
  return parseHistory(raw,hours);
}

export function parseHistory(raw, hours) {
  try {
    const data = archive.parse(JSON.parse(raw));
    if (data.coverage.length !== hours*60 || data.end % 60_000) throw Error();
    return data;
  } catch { throw new Error('Invalid remote archive format.'); }
}
