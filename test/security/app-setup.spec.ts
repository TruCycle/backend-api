import { Controller, Get, INestApplication, StreamableFile } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { configureApp } from '../../src/app-setup';
import { SkipResponseEnvelope } from '../../src/common/decorators/skip-response-envelope.decorator';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

@Controller('probe')
class ProbeController {
  @Get() ping() { return { ok: true }; }

  // Mirrors GET /messages/rooms/:roomId/messages/:messageId/image.
  @Get('image')
  @SkipResponseEnvelope()
  image() { return new StreamableFile(PNG, { type: 'image/png' }); }
}

// Boots through configureApp, the same function main.ts calls.
async function boot(environment: NodeJS.ProcessEnv): Promise<INestApplication> {
  const module = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  configureApp(app, environment);
  await app.init();
  return app;
}

// Headers every response must carry. The CSP is deliberately only
// frame-ancestors so Swagger UI (when enabled) can still load its scripts.
function expectSecurityHeaders(headers: Record<string, string | string[] | undefined>): void {
  expect(headers['x-powered-by']).toBeUndefined();
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['content-security-policy']).toBe("frame-ancestors 'none'");
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['strict-transport-security']).toBeUndefined();
}

describe('HTTP app configuration (configureApp)', () => {
  it('serves no docs or OpenAPI routes when API_DOCS_ENABLED is unset (production)', async () => {
    const app = await boot({});
    for (const route of ['/docs', '/docs/', '/docs-json', '/docs-yaml', '/openapi.json', '/swagger-custom.js']) {
      await request(app.getHttpServer()).get(route).expect(404);
    }
    await app.close();
  });

  it('serves docs only when explicitly enabled', async () => {
    const app = await boot({ API_DOCS_ENABLED: 'true' });
    await request(app.getHttpServer()).get('/openapi.json').expect(200);
    await app.close();
  });

  it('always serves email images, with docs off', async () => {
    const app = await boot({});
    await request(app.getHttpServer()).get('/email-assets/logo.png').expect(200).expect('Content-Type', /image\/png/);
    await app.close();
  });

  it('streams binary responses unchanged through the response interceptor', async () => {
    const app = await boot({});
    const response = await request(app.getHttpServer()).get('/probe/image').buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    }).expect(200).expect('Content-Type', /image\/png/);
    expect(Buffer.compare(response.body as Buffer, PNG)).toBe(0);
    await app.close();
  });

  it('sends security headers and no x-powered-by on API responses, errors and preflights', async () => {
    const app = await boot({ CORS_ORIGINS: 'https://trucycle.co.uk' });
    const server = app.getHttpServer();
    const responses = [
      await request(server).get('/probe').expect(200),
      await request(server).get('/does-not-exist').expect(404),
      await request(server).options('/probe').set('Origin', 'https://trucycle.co.uk').set('Access-Control-Request-Method', 'GET'),
      await request(server).get('/email-assets/logo.png').expect(200).expect('Content-Type', /image\/png/),
      await request(server).get('/probe/image').expect(200).expect('Content-Type', /image\/png/),
    ];
    for (const response of responses) expectSecurityHeaders(response.headers);
    await app.close();
  });

  it('still serves Swagger UI and its assets with correct types when docs are enabled', async () => {
    const app = await boot({ API_DOCS_ENABLED: 'true' });
    const server = app.getHttpServer();
    const page = await request(server).get('/docs/').expect(200).expect('Content-Type', /text\/html/);
    expectSecurityHeaders(page.headers);
    await request(server).get('/docs/swagger-ui-bundle.js').expect(200).expect('Content-Type', /javascript/);
    await request(server).get('/docs/swagger-ui-init.js').expect(200).expect('Content-Type', /javascript/);
    await request(server).get('/docs/swagger-ui.css').expect(200).expect('Content-Type', /text\/css/);
    await request(server).get('/swagger-custom.js').expect(200).expect('Content-Type', /javascript/);
    await app.close();
  });

  it('allows only configured origins for CORS, never a wildcard', async () => {
    const app = await boot({ CORS_ORIGINS: 'https://trucycle.co.uk' });
    const allowed = await request(app.getHttpServer()).options('/probe').set('Origin', 'https://trucycle.co.uk').set('Access-Control-Request-Method', 'GET');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://trucycle.co.uk');
    const denied = await request(app.getHttpServer()).options('/probe').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'GET');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });
});
