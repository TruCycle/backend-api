import { EmailService } from './email.service';

describe('EmailService provider outcomes', () => {
  const params = { to: 'fixture@example.invalid', subject: 'Verify your email', html: '<p>Fixture</p>' };
  const originalEnvironment = process.env;
  let provider: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...originalEnvironment, BREVO_API_KEY: 'fixture', RESEND_API_KEY: 'fixture' };
    provider = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    process.env = originalEnvironment;
  });

  it('reports provider acceptance without sending a duplicate', async () => {
    provider.mockResolvedValueOnce(new Response(null, { status: 202 }));
    await expect(new EmailService().sendEmail(params)).resolves.toEqual({ status: 'accepted' });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('uses the backup provider after a definitive configuration rejection', async () => {
    provider
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));
    await expect(new EmailService().sendEmail(params)).resolves.toEqual({ status: 'accepted' });
    expect(provider.mock.calls.map(([url]) => new URL(String(url)).hostname))
      .toEqual(['api.brevo.com', 'api.resend.com']);
  });

  it('does not retry an ambiguous provider failure through the backup', async () => {
    provider.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(new EmailService().sendEmail(params)).resolves.toEqual({ status: 'failed' });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('returns a timeout and aborts a stalled provider request', async () => {
    jest.useFakeTimers();
    provider.mockReturnValueOnce(new Promise(() => {}));
    const delivery = new EmailService().sendEmail(params);
    await jest.advanceTimersByTimeAsync(10000);
    await expect(delivery).resolves.toEqual({ status: 'timeout' });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('sends an optional plain-text part and Reply-To alongside the HTML', async () => {
    process.env = { ...originalEnvironment, RESEND_API_KEY: 'fixture' };
    delete process.env.BREVO_API_KEY;
    provider.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(new EmailService().sendEmail({ ...params, text: 'Plain fixture', replyTo: 'help@example.invalid' })).resolves.toEqual({ status: 'accepted' });
    const body = JSON.parse(String(provider.mock.calls[0][1].body));
    expect(new URL(String(provider.mock.calls[0][0])).hostname).toBe('api.resend.com');
    expect(body).toMatchObject({ html: '<p>Fixture</p>', text: 'Plain fixture', reply_to: 'help@example.invalid' });
  });

  it('sends the plain-text part and Reply-To through Brevo too', async () => {
    provider.mockResolvedValueOnce(new Response(null, { status: 201 }));
    await new EmailService().sendEmail({ ...params, text: 'Plain fixture', replyTo: 'help@example.invalid' });
    expect(JSON.parse(String(provider.mock.calls[0][1].body))).toMatchObject({ textContent: 'Plain fixture', replyTo: { email: 'help@example.invalid' } });
  });

  it('leaves the plain-text and Reply-To fields out when there are none', async () => {
    process.env = { ...originalEnvironment, RESEND_API_KEY: 'fixture' };
    delete process.env.BREVO_API_KEY;
    provider.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await new EmailService().sendEmail(params);
    const body = JSON.parse(String(provider.mock.calls[0][1].body));
    expect(body).not.toHaveProperty('text');
    expect(body).not.toHaveProperty('reply_to');
  });

  it('sends an idempotency key to Resend so a retried send is delivered once', async () => {
    process.env = { ...originalEnvironment, RESEND_API_KEY: 'fixture' };
    delete process.env.BREVO_API_KEY;
    provider.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await new EmailService().sendEmail({ ...params, idempotencyKey: 'notice/u-1' });
    expect(provider.mock.calls[0][1].headers).toMatchObject({ 'Idempotency-Key': 'notice/u-1' });
    provider.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await new EmailService().sendEmail(params);
    expect(provider.mock.calls[1][1].headers).not.toHaveProperty('Idempotency-Key');
  });
});
