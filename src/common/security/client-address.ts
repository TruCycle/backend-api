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
// - IPv6 clients are grouped by /64, the smallest prefix a host is usually given.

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

type RequestLike = { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } };

function proxyHops(environment: NodeJS.ProcessEnv): number {
  const value = environment.CLIENT_IP_PROXY_HOPS?.trim();
  if (!value) return 1;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 5) {
    throw new Error('CLIENT_IP_PROXY_HOPS must be an integer from 1 to 5');
  }
  return Number(value);
}

function header(request: RequestLike, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(',') : value;
}

// Returns the address as a plain IPv4/IPv6 string, or undefined when it is not one.
function parse(value: string | undefined): string | undefined {
  let address = value?.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!address) return undefined;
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

function key(address: string): string {
  return isIP(address) === 6 ? `${expandIpv6(address).slice(0, 4).join(':')}::/64` : address;
}

function isCloudflare(address: string): boolean {
  return cloudflare.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

export function clientAddress(request: RequestLike, environment: NodeJS.ProcessEnv = process.env): string {
  const hops = proxyHops(environment);
  const forwarded = (header(request, 'x-forwarded-for') ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const edgeHop = forwarded.length ? parse(forwarded[Math.max(0, forwarded.length - hops)]) : undefined;
  if (edgeHop && isCloudflare(edgeHop)) {
    const viaCloudflare = parse(header(request, 'cf-connecting-ip'));
    return key(viaCloudflare ?? edgeHop);
  }
  const address = edgeHop ?? parse(request.socket?.remoteAddress);
  return address ? key(address) : 'unknown';
}
