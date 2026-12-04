export default () => ({
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASS || 'postgres',
    name: process.env.DB_NAME || 'trucycle',
    ssl: process.env.DB_SSL === 'true',
    // Public CA certificate (PEM) that signs the database server certificate.
    sslCa: process.env.DB_SSL_CA || undefined,
    logging: process.env.DB_LOGGING === 'true',
    // Legacy TYPEORM_SYNC cannot authorise automatic schema changes.
    synchronize: false,
  },
});

