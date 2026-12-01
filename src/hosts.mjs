import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import glob from 'fast-glob';

export const safeAlias = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/;
export const defaultConfig = path.join(os.homedir(), '.ssh', 'config');

// Parse only unambiguous config tokens. A mixed quote or escape makes the
// whole directive ineligible, so a substring cannot become a connection target.
function wordsOf(line) {
  const words = [];
  for (let rest = line.trim(); rest && !rest.startsWith('#'); rest = rest.trimStart()) {
    const token = /^(?:"([^"\\]*)"|'([^'\\]*)'|([^\s"'\\]+))(?=\s|$)/.exec(rest);
    if (!token) return [];
    words.push(token[1] ?? token[2] ?? token[3]);
    rest = rest.slice(token[0].length);
  }
  return words;
}

function deniedBy(pattern, alias) {
  const glob = pattern.slice(1);
  if (!/^[A-Za-z0-9_.?*-]+$/.test(glob)) return false;
  const regex = glob.replaceAll('.', '\\.').replace(/\*+/g, '.*').replaceAll('?', '.');
  return new RegExp('^' + regex + '$', 'i').test(alias);
}

// OpenSSH resolves relative user Includes against ~/.ssh, even in nested files.
export async function discover(file = defaultConfig, sshDir = path.dirname(defaultConfig)) {
  const aliases = new Set();
  const seen = new Set();
  let bytes = 0;
  async function visit(filename, depth) {
    if (seen.has(filename)) return;
    if (depth > 16 || seen.size >= 128) throw new Error('Too many SSH configuration files.');
    seen.add(filename);
    let handle;
    try {
      handle = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let contents;
    try {
      const stat = await handle.stat();
      bytes += stat.size;
      if (!stat.isFile() || bytes > 2_000_000) throw new Error('SSH configuration exceeds the size limit.');
      contents = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
    let unconditional = true;
    for (const line of contents.split(/\r?\n/)) {
      const match = /^\s*(host|match|include)(?:\s*=\s*|\s+)(.*)$/i.exec(line);
      if (!match) continue;
      const words = wordsOf(match[2]);
      switch (match[1].toLowerCase()) {
        case 'host':
          unconditional = words.length === 1 && words[0] === '*';
          for (const alias of words.filter(word => safeAlias.test(word))) {
            if (!words.some(word => word.startsWith('!') && deniedBy(word, alias))) aliases.add(alias);
          }
          break;
        case 'match':
          unconditional = false;
          break;
        case 'include':
          if (!unconditional) break;
          for (const pattern of words) {
            const expanded = pattern.startsWith('~/') ? path.join(os.homedir(), pattern.slice(2)) : pattern;
            const files = await glob(expanded, {cwd: sshDir, absolute: true, onlyFiles: true, dot: true,
              globstar: false, braceExpansion: false, extglob: false});
            for (const name of files.sort()) await visit(name, depth + 1);
          }
      }
    }
  }
  await visit(path.resolve(file), 0);
  return [...aliases].sort();
}
