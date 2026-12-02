import { Controller, Get, INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { setupApiDocs } from '../../src/common/security/api-docs';
import { apiDocsEnabled } from '../../src/common/security/http-exposure';

@Controller('ping')
class PingController {
  @Get() ping() { return 'pong'; }
}

async function bootWith(environment: NodeJS.ProcessEnv): Promise<INestApplication> {
  const module = await Test.createTestingModule({ controllers: [PingController] }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  // Same decision main.ts makes at boot.
  if (apiDocsEnabled(environment)) setupApiDocs(app);
  await app.init();
  return app;
}

describe('API documentation exposure', () => {
  it('serves no docs or OpenAPI routes when API_DOCS_ENABLED is unset (production)', async () => {
    const app = await bootWith({});
    for (const path of ['/docs', '/docs/', '/docs-json', '/docs-yaml', '/openapi.json']) {
      await request(app.getHttpServer()).get(path).expect(404);
    }
    await app.close();
  });

  it('serves them only when explicitly enabled', async () => {
    const app = await bootWith({ API_DOCS_ENABLED: 'true' });
    await request(app.getHttpServer()).get('/openapi.json').expect(200);
    await app.close();
  });
});
