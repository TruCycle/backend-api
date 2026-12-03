import { frontendOrigin } from '../utils/frontend-origin';

// Allowed browser origins for HTTP and WebSocket CORS. A wildcard is never
// returned: '*' entries are ignored, and when CORS_ORIGINS is empty the
// configured frontend origin is used so a missing variable cannot open the API.
export function allowedOrigins(environment: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (environment.CORS_ORIGINS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry && entry !== '*')
    .map(normalizeOrigin)
    .filter((origin): origin is string => origin !== null);
  if (configured.length) return [...new Set(configured)];
  const fallback = frontendOrigin(environment);
  return fallback ? [fallback] : [];
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return null;
    if (url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// API documentation (Swagger UI and the OpenAPI document) is served only when
// explicitly enabled. Production leaves API_DOCS_ENABLED unset.
export function apiDocsEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.API_DOCS_ENABLED === 'true';
}
