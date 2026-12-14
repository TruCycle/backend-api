import { corsOptions } from '../../app-setup';
import { allowedOrigins, apiDocsEnabled } from './http-exposure';

describe('allowedOrigins', () => {
  it('never returns a wildcard', () => {
    expect(allowedOrigins({ CORS_ORIGINS: '*' })).toEqual(['https://trucycle.co.uk']);
    expect(allowedOrigins({ CORS_ORIGINS: '*, https://trucycle.co.uk' })).toEqual(['https://trucycle.co.uk']);
  });

  it('falls back to the frontend origin when CORS_ORIGINS is missing or empty', () => {
    expect(allowedOrigins({})).toEqual(['https://trucycle.co.uk']);
    expect(allowedOrigins({ CORS_ORIGINS: ' ', FRONTEND_BASE_URL: 'https://app.example.org/path' })).toEqual(['https://app.example.org']);
  });

  it('keeps explicit https origins and drops invalid or non-origin entries', () => {
    expect(allowedOrigins({ CORS_ORIGINS: 'https://trucycle.co.uk, https://www.trucycle.co.uk/, http://evil.example, https://x.example/path, nonsense' }))
      .toEqual(['https://trucycle.co.uk', 'https://www.trucycle.co.uk']);
  });

  it('allows plain http only for local development hosts', () => {
    expect(allowedOrigins({ CORS_ORIGINS: 'http://localhost:5173' })).toEqual(['http://localhost:5173']);
  });
});

describe('apiDocsEnabled', () => {
  it('is off unless explicitly enabled', () => {
    expect(apiDocsEnabled({})).toBe(false);
    expect(apiDocsEnabled({ NODE_ENV: 'development' })).toBe(false);
    expect(apiDocsEnabled({ API_DOCS_ENABLED: 'TRUE' })).toBe(false);
    expect(apiDocsEnabled({ API_DOCS_ENABLED: 'true' })).toBe(true);
  });
});

describe('corsOptions', () => {
  it('exposes Retry-After on explicit origins with credentials disabled', () => {
    const options = corsOptions({ CORS_ORIGINS: 'https://trucycle.co.uk, *' });
    expect(options.origin).toEqual(['https://trucycle.co.uk']);
    expect(options.credentials).toBe(false);
    expect(options.exposedHeaders).toEqual(['Retry-After']);
  });
});
