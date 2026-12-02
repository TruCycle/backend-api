import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { setupApiDocs } from './common/security/api-docs';
import { allowedOrigins, apiDocsEnabled } from './common/security/http-exposure';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { safeFailure } from './common/utils/safe-log';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  // CORS: explicit origins only, never a wildcard (see http-exposure.ts).
  app.enableCors({ origin: allowedOrigins(), credentials: false });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  const reflector = app.get(Reflector);
  app.useGlobalInterceptors(new ResponseInterceptor(reflector));

  // API docs are off unless API_DOCS_ENABLED=true (production leaves it unset).
  if (apiDocsEnabled()) setupApiDocs(app);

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
