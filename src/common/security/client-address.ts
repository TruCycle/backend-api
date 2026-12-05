import { BlockList, isIP } from 'node:net';

// Which address a request came from, for rate-limit keys only (never for
// authorisation). The app does not set Express `trust proxy`, so req.ip is the
// Railway edge, shared by every client. This resolves the client the same way
// `trust proxy = <hops>` would, without changing req.ip for the rest of the app.
//
// Assumptions (SEC-TC-REL-04):
// - The Railway edge appends the address it accepted the connection from as the
//   rightmost X-Forwarded-For entry. Entries to its left are whatever the client
//   sent and are never used. CLIENT_IP_PROXY_HOPS (default 1) counts the proxies
//   we run that append an entry; raise it only if another proxy is added.
// - CF-Connecting-IP is trusted only when that edge-appended hop is a published
//   Cloudflare address. Cloudflare overwrites the header, so a client that talks
//   to the origin directly cannot choose its key by sending one. Cloudflare
//   Workers reach origins with a fixed CF-Connecting-IP and share one budget.
// - If CF-Connecting-IP was repeated or comma-joined, the first valid entry is used.
// - IPv6 clients are grouped by /64, the smallest prefix a host is usually given.
// - Ports are stripped. A private, loopback, link-local or otherwise non-global
//   result, or none at all, means no address budget for that request rather
//   than one key shared by everyone.

// https://www.cloudflare.com/ips/ (fetched 2026-12). Add a range here if Cloudflare publishes one.
const cloudflareRanges: Array<[string, number, 'ipv4' | 'ipv6']> = [
  ['173.245.48.0', 20, 'ipv4'], ['103.21.244.0', 22, 'ipv4'], ['103.22.200.0', 22, 'ipv4'],
  ['103.31.4.0', 22, 'ipv4'], ['141.101.64.0', 18, 'ipv4'], ['108.162.192.0', 18, 'ipv4'],
  ['190.93.240.0', 20, 'ipv4'], ['188.114.96.0', 20, 'ipv4'], ['197.234.240.0', 22, 'ipv4'],
  ['198.41.128.0', 17, 'ipv4'], ['162.158.0.0', 15, 'ipv4'], ['104.16.0.0', 13, 'ipv4'],
  ['104.24.0.0', 14, 'ipv4'], ['172.64.0.0', 13, 'ipv4'], ['131.0.72.0', 22, 'ipv4'],
  ['2400:cb00::', 32, 'ipv6'], ['2606:4700::', 32, 'ipv6'], ['2803:f800::', 32, 'ipv6'],
  ['2405:b500::', 32, 'ipv6'], ['2405:8100::', 32, 'ipv6'], ['2a06:98c0::', 29, 'ipv6'],
  ['2c0f:f248::', 32, 'ipv6'],
];
const cloudflare = new BlockList();
for (const [network, prefix, family] of cloudflareRanges) cloudflare.addSubnet(network, prefix, family);

// Addresses that are never one client on the public internet: private, shared
// carrier NAT, loopback, link-local, documentation, multicast and reserved.
// A request resolving to one of these has no address budget (never one shared key).
const nonGlobal = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonGlobal.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) nonGlobal.addSubnet(network, prefix, 'ipv6');

type RequestLike = { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } };

export function parseProxyHops(environment: NodeJS.ProcessEnv = process.env): number {
  const value = environment.CLIENT_IP_PROXY_HOPS?.trim();
  if (!value) return 1;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 5) {
    throw new Error('CLIENT_IP_PROXY_HOPS must be an integer from 1 to 5');
  }
  return Number(value);
}

function entries(request: RequestLike, name: string): string[] {
  const value = request.headers[name];
  return (Array.isArray(value) ? value.join(',') : value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

// Returns the address as a plain IPv4/IPv6 string, or undefined when it is not one.
// Accepts "1.2.3.4:5678" and "[v6]:port" as proxies sometimes write them.
function parse(value: string | undefined): string | undefined {
  let address = value?.trim();
  if (!address) return undefined;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(address);
  if (bracketed) address = bracketed[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d{1,5}$/.test(address)) address = address.slice(0, address.lastIndexOf(':'));
  address = address.replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) address = mapped[1];
  return isIP(address) ? address.toLowerCase() : undefined;
}

function expandIpv6(address: string): string[] {
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  if (right.length && right[right.length - 1].includes('.')) {
    const [a, b, c, d] = right.pop()!.split('.').map(Number);
    right.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
  }
  const fill = address.includes('::') ? Array(8 - left.length - right.length).fill('0') : [];
  return [...left, ...fill, ...right].map((group) => parseInt(group, 16).toString(16));
}

const family = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

function key(address: string | undefined): string | undefined {
  if (!address || nonGlobal.check(address, family(address))) return undefined;
  return isIP(address) === 6 ? `${expandIpv6(address).slice(0, 4).join(':')}::/64` : address;
}

// The budget key for the client, or undefined when no globally routed client
// address is known (the caller then skips the address budget for this request).
export function clientAddress(request: RequestLike, hops = 1): string | undefined {
  const forwarded = entries(request, 'x-forwarded-for');
  const edgeHop = forwarded.length ? parse(forwarded[Math.max(0, forwarded.length - hops)]) : undefined;
  if (edgeHop && cloudflare.check(edgeHop, family(edgeHop))) {
    // Never fall back to the Cloudflare edge itself: it is shared by many clients.
    const viaCloudflare = entries(request, 'cf-connecting-ip').map(parse).find(Boolean);
    return key(viaCloudflare);
  }
  return key(edgeHop ?? parse(request.socket?.remoteAddress));
}
