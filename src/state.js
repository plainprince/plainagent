import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const STATE_DIR = join(homedir(), '.plainagent');
const STATE_FILE = join(STATE_DIR, 'state.json');

export function loadState() {
  try {
    if (!existsSync(STATE_FILE)) return { version: 1, setupComplete: false };
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { version: 1, setupComplete: false };
  }
}

export function saveState(state) {
  try {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch {}
}