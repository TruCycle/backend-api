import * as fs from 'fs';
import * as path from 'path';

import { ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { setupApiDocs } from './common/security/api-docs';
import { allowedOrigins, apiDocsEnabled } from './common/security/http-exposure';

export function corsOptions(environment: NodeJS.ProcessEnv = process.env) {
  return {
    origin: allowedOrigins(environment),
    credentials: false,
    // Allow browser clients on trucycle.co.uk to read Retry-After on HTTP 429 responses.
    exposedHeaders: ['Retry-After'],
  };
}

// Everything main.ts applies to the HTTP app, in one place so tests boot the
// same configuration rather than a copy of it.
export function configureApp(app: NestExpressApplication, environment: NodeJS.ProcessEnv = process.env): void {
  // First, so preflights, static files, docs and errors all get them.
  app.disable('x-powered-by');
  app.use(securityHeaders);

  // CORS: explicit origins only, never a wildcard (see http-exposure.ts).
  app.enableCors(corsOptions(environment));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor(app.get(Reflector)));

  // Images referenced by transactional emails (EmailService rewrites them to
  // ${BACKEND_BASE_URL}/email-assets/...). Always served; nothing else in public/ is.
  for (const dir of [path.join(process.cwd(), 'public', 'email-assets'), path.join(__dirname, '..', 'public', 'email-assets')]) {
    if (fs.existsSync(dir)) {
      app.useStaticAssets(dir, { prefix: '/email-assets/' });
      break;
    }
  }

  // API docs are off unless API_DOCS_ENABLED=true (production leaves it unset).
  if (apiDocsEnabled(environment)) setupApiDocs(app);
}

// Baseline headers for every HTTP response. The CSP sets only frame-ancestors
// so Swagger UI (when enabled) still loads. HSTS is added at the Cloudflare edge.
function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}
