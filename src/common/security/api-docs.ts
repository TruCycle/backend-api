import * as fs from 'fs';
import * as path from 'path';

import { NestExpressApplication } from '@nestjs/platform-express';
import type { Express, Request, Response } from 'express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

// Swagger UI at /docs and the OpenAPI document at /openapi.json. Called only
// when apiDocsEnabled() is true; otherwise none of these routes exist.
export function setupApiDocs(app: NestExpressApplication): void {
  const config = new DocumentBuilder()
    .setTitle('TruCycle API')
    .setDescription('TruCycle REST API')
    .setVersion('0.1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Paste token only — no Bearer, no quotes.',
      },
      'bearer',
    )
    .build();
  const document = SwaggerModule.createDocument(app, config);

  // Static assets for Swagger customisation: CWD/public (dev) or dist/public (prod).
  for (const dir of [path.join(process.cwd(), 'public'), path.join(__dirname, '..', '..', '..', 'public')]) {
    if (fs.existsSync(dir)) {
      app.useStaticAssets(dir);
      break;
    }
  }

  SwaggerModule.setup('docs', app, document, {
    swaggerOptions: { persistAuthorization: true },
    customSiteTitle: 'TruCycle API Docs',
    customJs: '/swagger-custom.js',
  });

  const express: Express = app.getHttpAdapter().getInstance();
  express.get('/openapi.json', (_req: Request, res: Response) => {
    res.type('application/json').send(document);
  });
}
