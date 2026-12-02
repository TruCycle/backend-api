import { clientAddress, parseProxyHops } from './client-address';

type Req = Parameters<typeof clientAddress>[0];
const req = (headers: Record<string, string | string[]>, remoteAddress?: string): Req =>
  ({ headers, socket: { remoteAddress } }) as unknown as Req;

// Public, globally routed examples. Documentation ranges are deliberately not used:
// they are not global and the limiter skips them.
const CLIENT = '81.2.69.7';
const OTHER = '86.12.34.4';
const CLOUDFLARE_EDGE = '172.70.1.2';

describe('clientAddress', () => {
  it('uses the address the Railway edge appended, not the hops a client wrote itself', () => {
    expect(clientAddress(req({ 'x-forwarded-for': CLIENT }))).toBe(CLIENT);
    expect(clientAddress(req({ 'x-forwarded-for': `1.1.1.1, 9.9.9.9, ${CLIENT}` }))).toBe(CLIENT);
  });

  it('trusts CF-Connecting-IP only when the edge saw a Cloudflare address', () => {
    expect(clientAddress(req({ 'x-forwarded-for': `${OTHER}, ${CLOUDFLARE_EDGE}`, 'cf-connecting-ip': OTHER }))).toBe(OTHER);
  });

  it('ignores a CF-Connecting-IP a client sent straight to the origin', () => {
    expect(clientAddress(req({ 'x-forwarded-for': CLIENT, 'cf-connecting-ip': OTHER }))).toBe(CLIENT);
    expect(clientAddress(req({ 'x-forwarded-for': `${CLOUDFLARE_EDGE}, ${CLIENT}`, 'cf-connecting-ip': OTHER }))).toBe(CLIENT);
  });

  it('takes the first valid entry of a repeated CF-Connecting-IP, only behind Cloudflare', () => {
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE, 'cf-connecting-ip': `garbage, ${OTHER}, ${CLIENT}` }))).toBe(OTHER);
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE, 'cf-connecting-ip': [OTHER, CLIENT] }))).toBe(OTHER);
    expect(clientAddress(req({ 'x-forwarded-for': CLIENT, 'cf-connecting-ip': `${OTHER}, ${OTHER}` }))).toBe(CLIENT);
  });

  it('never keys a Cloudflare request by the shared edge address', () => {
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE }))).toBeUndefined();
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE, 'cf-connecting-ip': 'not-an-ip' }))).toBeUndefined();
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE, 'cf-connecting-ip': '10.1.2.3' }))).toBeUndefined();
  });

  it('strips ports from forwarded entries', () => {
    expect(clientAddress(req({ 'x-forwarded-for': `${CLIENT}:5678` }))).toBe(CLIENT);
    expect(clientAddress(req({ 'x-forwarded-for': '[2a02:c7c:1:2::1]:443' }))).toBe('2a02:c7c:1:2::/64');
    expect(clientAddress(req({ 'x-forwarded-for': `${CLOUDFLARE_EDGE}:443`, 'cf-connecting-ip': `${OTHER}:1234` }))).toBe(OTHER);
  });

  it('returns no address for private, loopback, link-local, other non-global or missing addresses', () => {
    for (const address of ['10.0.0.9', '172.16.4.4', '192.168.1.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0',
      '203.0.113.7', '198.51.100.4', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '2001:db8::1', 'ff02::1']) {
      expect(clientAddress(req({ 'x-forwarded-for': address }))).toBeUndefined();
    }
    expect(clientAddress(req({}))).toBeUndefined();
    expect(clientAddress(req({}, '10.0.0.9'))).toBeUndefined();
    expect(clientAddress(req({ 'x-forwarded-for': 'garbage' }, '10.0.0.9'))).toBeUndefined();
  });

  it('falls back to a global socket peer when nothing was forwarded', () => {
    expect(clientAddress(req({}, `::ffff:${CLIENT}`))).toBe(CLIENT);
  });

  it('groups an IPv6 client by its /64 so rotating the interface id does not reset its budget', () => {
    expect(clientAddress(req({ 'x-forwarded-for': '2a02:c7c:1:2:aaaa::1' }))).toBe('2a02:c7c:1:2::/64');
    expect(clientAddress(req({ 'x-forwarded-for': '2A02:C7C:1:2:ffff:ffff:ffff:ffff' }))).toBe('2a02:c7c:1:2::/64');
    expect(clientAddress(req({ 'x-forwarded-for': '2606:4700::1', 'cf-connecting-ip': '2a02:c7c:9::5' }))).toBe('2a02:c7c:9:0::/64');
  });

  it('honours a configured proxy hop count and validates it', () => {
    const headers = { 'x-forwarded-for': `${OTHER}, ${CLIENT}, 10.1.1.1` };
    expect(clientAddress(req(headers), 2)).toBe(CLIENT);
    expect(parseProxyHops({})).toBe(1);
    expect(parseProxyHops({ CLIENT_IP_PROXY_HOPS: '2' })).toBe(2);
    for (const value of ['0', '6', '1.5', 'x']) expect(() => parseProxyHops({ CLIENT_IP_PROXY_HOPS: value })).toThrow('CLIENT_IP_PROXY_HOPS');
  });
});
