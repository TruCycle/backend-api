import { clientAddress } from './client-address';

type Req = Parameters<typeof clientAddress>[0];
const req = (headers: Record<string, string>, remoteAddress = '10.0.0.9'): Req =>
  ({ headers, socket: { remoteAddress } }) as unknown as Req;

const CLOUDFLARE_EDGE = '172.70.1.2';

describe('clientAddress', () => {
  it('uses the address the Railway edge appended, not the hops a client wrote itself', () => {
    expect(clientAddress(req({ 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
    expect(clientAddress(req({ 'x-forwarded-for': '1.1.1.1, 9.9.9.9, 203.0.113.7' }))).toBe('203.0.113.7');
  });

  it('trusts CF-Connecting-IP only when the edge saw a Cloudflare address', () => {
    expect(clientAddress(req({ 'x-forwarded-for': `198.51.100.4, ${CLOUDFLARE_EDGE}`, 'cf-connecting-ip': '198.51.100.4' }))).toBe('198.51.100.4');
  });

  it('ignores a CF-Connecting-IP a client sent straight to the origin', () => {
    expect(clientAddress(req({ 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '198.51.100.99' }))).toBe('203.0.113.7');
    expect(clientAddress(req({ 'x-forwarded-for': `${CLOUDFLARE_EDGE}, 203.0.113.7`, 'cf-connecting-ip': '198.51.100.99' }))).toBe('203.0.113.7');
  });

  it('falls back to the forwarding hop when a Cloudflare request carries no usable client header', () => {
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE }))).toBe(CLOUDFLARE_EDGE);
    expect(clientAddress(req({ 'x-forwarded-for': CLOUDFLARE_EDGE, 'cf-connecting-ip': 'not-an-ip' }))).toBe(CLOUDFLARE_EDGE);
  });

  it('falls back to the socket peer without forwarding headers, and on garbage', () => {
    expect(clientAddress(req({}))).toBe('10.0.0.9');
    expect(clientAddress(req({ 'x-forwarded-for': 'garbage' }))).toBe('10.0.0.9');
    expect(clientAddress(req({}, '::ffff:192.0.2.5'))).toBe('192.0.2.5');
    expect(clientAddress({ headers: {}, socket: {} } as unknown as Req)).toBe('unknown');
  });

  it('groups an IPv6 client by its /64 so rotating the interface id does not reset its budget', () => {
    expect(clientAddress(req({ 'x-forwarded-for': '2001:db8:1:2:aaaa::1' }))).toBe('2001:db8:1:2::/64');
    expect(clientAddress(req({ 'x-forwarded-for': '2001:DB8:1:2:ffff:ffff:ffff:ffff' }))).toBe('2001:db8:1:2::/64');
    expect(clientAddress(req({ 'x-forwarded-for': '2606:4700::1', 'cf-connecting-ip': '2001:db8:9::5' }))).toBe('2001:db8:9:0::/64');
  });

  it('honours a configured proxy hop count', () => {
    const headers = { 'x-forwarded-for': '198.51.100.4, 203.0.113.7, 10.1.1.1' };
    expect(clientAddress(req(headers), { CLIENT_IP_PROXY_HOPS: '2' })).toBe('203.0.113.7');
    expect(() => clientAddress(req(headers), { CLIENT_IP_PROXY_HOPS: '0' })).toThrow('CLIENT_IP_PROXY_HOPS');
  });
});
