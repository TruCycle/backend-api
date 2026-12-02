import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';

import { configureApp } from './app-setup';
import { AppModule } from './app.module';
import { apiDocsEnabled } from './common/security/http-exposure';
import { safeFailure } from './common/utils/safe-log';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  configureApp(app);

  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(
    `API running on port ${port}${apiDocsEnabled() ? ' (docs at /docs, OpenAPI JSON at /openapi.json)' : ''}`,
  );
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(safeFailure('application_bootstrap', err));
  process.exit(1);
});
