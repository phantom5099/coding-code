import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AgentError } from '@codingcode/util';

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = [parts[0]!, parts[1]!];
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().split('%')[0]!;
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return isBlockedIpv4(mapped);
  }
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb')
  ) {
    return true;
  }
  return false;
}

export function isPrivateOrMetadataIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

export async function assertPublicUrlAndDns(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal'
  ) {
    throw new AgentError(
      'SANDBOX_NETWORK_DENIED',
      `Blocked fetch_url target "${host}": private/loopback/metadata hosts are not allowed`
    );
  }

  if (isIP(host) !== 0) {
    if (isPrivateOrMetadataIp(host)) {
      throw new AgentError(
        'SANDBOX_NETWORK_DENIED',
        `Blocked fetch_url IP "${host}": private, loopback, or cloud metadata addresses are denied`
      );
    }
    return;
  }

  const records = await lookup(host, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new AgentError('TOOL_EXECUTION_FAILED', `DNS lookup returned no addresses for "${host}"`);
  }
  for (const rec of records) {
    if (isPrivateOrMetadataIp(rec.address)) {
      throw new AgentError(
        'SANDBOX_NETWORK_DENIED',
        `Blocked fetch_url host "${host}" resolving to non-public IP ${rec.address}`
      );
    }
  }
}
