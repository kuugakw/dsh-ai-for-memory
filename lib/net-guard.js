// @ts-check
/**
 * One rule for plugin-initiated requests that a model can steer.
 *
 * `aim_api action=test` fetches `{base_url}/models` with an address the model
 * chose. Without a target check that is an SSRF primitive: loopback ports,
 * RFC1918 hosts and the cloud metadata address (169.254.169.254) become
 * reachable, and the JSON answer comes back in the tool result. The retrieval
 * endpoints do not use this guard on purpose — a local Embedding server on
 * 127.0.0.1 is a supported configuration, and those URLs belong to the user.
 *
 * The guard has three parts, and all three matter:
 *  - scheme allow-list (http/https only);
 *  - no loopback / private / link-local / CGNAT / ULA / multicast literal;
 *  - resolve the name and reject it when *any* answer is non-public, so a name
 *    that points at 127.0.0.1 or an intranet host is refused too.
 *
 * It does not pin the resolved address for the actual connection: a DNS answer
 * that changes between the check and the request is a narrow, documented gap
 * (see docs/residual-risks.md).
 */

import { lookup as dnsLookup } from 'node:dns/promises';

/** @param {string} value @returns {number | null} */
function ipv4ToInt(value) {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let total = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    total = total * 256 + octet;
  }
  return total;
}

/** @param {number} value @returns {string} */
function intToIpv4(value) {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / (2 ** shift)) % 256).join('.');
}

/** @param {number} value @param {number} base @param {number} bits */
function inV4Range(value, base, bits) {
  const size = 2 ** (32 - bits);
  return Math.floor(value / size) === Math.floor(base / size);
}

/** Ranges that must never be reachable through a model-chosen URL.
 * @type {Array<[string, number]>} */
const BLOCKED_V4 = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. 169.254.169.254 metadata
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255
];

/**
 * Expand an IPv6 literal into eight hextets, or null when it is not one.
 * @param {string} value
 * @returns {number[] | null}
 */
function ipv6ToHextets(value) {
  let text = String(value ?? '').trim().toLowerCase();
  if (text.startsWith('[')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (text === '' || !/^[0-9a-f:.]+$/.test(text)) return null;

  const split = text.indexOf('::');
  const headText = split >= 0 ? text.slice(0, split) : text;
  const tailText = split >= 0 ? text.slice(split + 2) : '';
  if (tailText.includes('::')) return null;

  /** @param {string} part @returns {number[] | null} */
  const toHextets = (part) => {
    if (part === '') return [];
    const groups = part.split(':');
    /** @type {number[]} */
    const out = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      if (group.includes('.')) {
        // An embedded IPv4 tail must be the last group.
        if (index !== groups.length - 1) return null;
        const v4 = ipv4ToInt(group);
        if (v4 === null) return null;
        out.push(Math.floor(v4 / 65536), v4 % 65536);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };

  const head = toHextets(headText);
  const tail = toHextets(tailText);
  if (head === null || tail === null) return null;
  if (split < 0) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
}

/**
 * @param {number[]} hextets
 * @returns {'public' | 'private' | 'invalid'}
 */
function classifyIpv6Hextets(hextets) {
  if (hextets.length !== 8) return 'invalid';
  /** @param {number} count */
  const zeros = (count) => hextets.slice(0, count).every((item) => item === 0);
  // `::` (unspecified) and `::1` (loopback).
  if (zeros(8)) return 'private';
  if (zeros(7) && hextets[7] === 1) return 'private';
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) forms carry a
  // v4 address that decides the verdict: `::ffff:127.0.0.1` is loopback.
  const embeddedV4 = () => intToIpv4(hextets[6] * 65536 + hextets[7]);
  if (zeros(5) && (hextets[5] === 0xffff || hextets[5] === 0)) {
    return classifyIpv4(embeddedV4());
  }
  // NAT64 well-known prefix 64:ff9b::/96 wraps a v4 destination too.
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b
    && hextets.slice(2, 6).every((item) => item === 0)) {
    return classifyIpv4(embeddedV4());
  }
  // IPv6 transition mechanisms that carry an IPv4 destination: 6to4
  // (2002::/16) and Teredo (2001::/32). A host with either route could reach a
  // private v4 target through them, so they are not "public" for this guard.
  if (hextets[0] === 0x2002) return 'private';
  if (hextets[0] === 0x2001 && hextets[1] === 0x0000) return 'private';
  if ((hextets[0] & 0xffc0) === 0xfe80) return 'private'; // link-local fe80::/10
  if ((hextets[0] & 0xfe00) === 0xfc00) return 'private'; // unique local fc00::/7
  if ((hextets[0] & 0xff00) === 0xff00) return 'private'; // multicast ff00::/8
  if (hextets[0] === 0x2001 && hextets[1] === 0xdb8) return 'private'; // documentation
  return 'public';
}

/** @param {string} value @returns {'public' | 'private' | 'invalid'} */
function classifyIpv4(value) {
  const parsed = ipv4ToInt(value);
  if (parsed === null) return 'invalid';
  for (const [base, bits] of BLOCKED_V4) {
    const baseValue = ipv4ToInt(base);
    if (baseValue === null) continue;
    if (inV4Range(parsed, baseValue, bits)) return 'private';
  }
  return 'public';
}

/**
 * Classify one literal IP address.
 * @param {string} address
 * @returns {'public' | 'private' | 'invalid'}
 */
export function classifyAddress(address) {
  const text = String(address ?? '').trim();
  if (text === '') return 'invalid';
  if (text.includes(':')) {
    const hextets = ipv6ToHextets(text);
    if (hextets === null) return 'invalid';
    return classifyIpv6Hextets(hextets);
  }
  return classifyIpv4(text);
}

/** Names that never need DNS to be recognised as local. */
const LOCAL_HOSTNAME = /(^|\.)(localhost|local|internal|home\.arpa)$/i;

/**
 * Decide whether a URL may be fetched on behalf of a model.
 *
 * @param {any} rawUrl
 * @param {{lookup?: (host: string, options: {all: true}) => Promise<any>, allowPrivate?: boolean}} [options]
 * @returns {Promise<{ok: true, url: URL} | {ok: false, error: string}>}
 */
export async function checkPublicTarget(rawUrl, options = /** @type {any} */ ({})) {
  let url;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    return { ok: false, error: '地址不是合法 URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `只允许 http/https，收到 ${url.protocol.replace(':', '')}` };
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === '') return { ok: false, error: '地址缺少主机名' };
  if (options.allowPrivate === true) return { ok: true, url };

  const literal = classifyAddress(host);
  if (literal === 'private') {
    return { ok: false, error: `拒绝访问回环/私网/链路本地地址：${host}` };
  }
  if (literal === 'public') return { ok: true, url };
  if (LOCAL_HOSTNAME.test(host)) {
    return { ok: false, error: `拒绝访问本机域名：${host}` };
  }

  const lookup = typeof options.lookup === 'function' ? options.lookup : dnsLookup;
  let answers;
  try {
    answers = await lookup(host, { all: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `无法解析 ${host}：${detail}` };
  }
  const rows = Array.isArray(answers) ? answers : [];
  if (rows.length === 0) return { ok: false, error: `无法解析 ${host}` };
  for (const row of rows) {
    const address = typeof row === 'string' ? row : row?.address;
    const verdict = classifyAddress(address);
    if (verdict !== 'public') {
      return { ok: false, error: `${host} 解析到非公网地址 ${String(address ?? '未知')}` };
    }
  }
  return { ok: true, url };
}
