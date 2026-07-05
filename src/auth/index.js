import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { startClineDeviceAuth, completeClineDeviceAuth, refreshClineToken, formatProviderOAuthApiKey } from '@cline/core';
import { getClineEnvironmentConfig } from '@cline/shared';

const DEFAULT_API_BASE_URL = 'https://api.cline.bot';
const CONFIG_DIR = join(homedir(), '.plainagent');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

function ensureConfigDir() {
  try { if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true }); } catch {}
}

function readConfigFile() {
  try {
    ensureConfigDir();
    if (existsSync(CONFIG_FILE)) return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch {}
  return {};
}

function writeConfigFile(data) {
  try {
    ensureConfigDir();
    const existing = readConfigFile();
    writeFileSync(CONFIG_FILE, JSON.stringify({ ...existing, ...data }, null, 2), 'utf8');
  } catch {}
}

export function getStoredClineApiKey() {
  return readConfigFile().clineApiKey || null;
}

export function getStoredClineCredentials() {
  const raw = readConfigFile().clineCredentials;
  return raw && typeof raw === 'object' ? raw : null;
}

function persistCline(credentials) {
  writeConfigFile({
    clineCredentials: credentials,
    clineApiKey: formatProviderOAuthApiKey('cline', { access: credentials.access }),
  });
}

export async function isClineAuthenticated() {
  const creds = getStoredClineCredentials();
  if (!creds) return false;

  if (creds.expires && Date.now() >= creds.expires - 60000) {
    try {
      const envConfig = getClineEnvironmentConfig();
      const refreshed = await refreshClineToken(creds, { apiBaseUrl: envConfig?.apiBaseUrl || DEFAULT_API_BASE_URL });
      persistCline(refreshed);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

export async function authenticateCline() {
  console.log('\nPlainAgent needs Cline authentication.');
  console.log('This uses a device login flow.\n');

  let deviceAuth;
  try {
    deviceAuth = await startClineDeviceAuth({ requestTimeoutMs: 300000 });
  } catch (err) {
    console.error('Failed to start device auth:', err.message || err);
    throw err;
  }

  console.log(`\n1. Visit: ${deviceAuth.verificationUri}`);
  console.log(`2. Enter code: ${deviceAuth.userCode}`);
  console.log('\nWaiting for you to complete authentication...\n');

  let credentials;
  try {
    const envConfig = getClineEnvironmentConfig();
    credentials = await completeClineDeviceAuth({
      deviceCode: deviceAuth.deviceCode,
      expiresInSeconds: deviceAuth.expiresInSeconds,
      pollIntervalSeconds: deviceAuth.pollIntervalSeconds,
      apiBaseUrl: envConfig?.apiBaseUrl || DEFAULT_API_BASE_URL,
    });
  } catch (err) {
    console.error('\nAuthentication failed or timed out:', err.message || err);
    throw err;
  }

  persistCline(credentials);
  console.log('\nCline authenticated successfully!');
  return credentials;
}

export async function ensureAuthenticated() {
  if (await isClineAuthenticated()) return;
  await authenticateCline();
}