import { databaseSslOption } from './database-tls';

export interface DatabaseSettings {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly name: string;
  readonly ssl: boolean;
  readonly sslCa?: string;
  readonly logging: boolean;
}

// Runtime and release CLI share connection/TLS settings, but never startup DDL.
export function buildDatabaseOptions(settings: DatabaseSettings) {
  return {
    type: 'postgres' as const,
    host: settings.host,
    port: settings.port,
    username: settings.user,
    password: settings.password,
    database: settings.name,
    ssl: databaseSslOption(settings),
    logging: settings.logging,
    schema: 'public',
    migrationsTableName: 'migrations',
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    // PostgresDriver.afterConnect otherwise attempts CREATE EXTENSION itself.
    installExtensions: false,
    migrationsTransactionMode: 'each' as const,
  };
}

interface ConfigReader {
  get(key: string): unknown;
  getOrThrow(key: string): unknown;
}

export function databaseSettingsFromConfig(config: ConfigReader): DatabaseSettings {
  return {
    host: config.getOrThrow('db.host') as string,
    port: config.getOrThrow('db.port') as number,
    user: config.getOrThrow('db.user') as string,
    password: config.getOrThrow('db.password') as string,
    name: config.getOrThrow('db.name') as string,
    ssl: (config.get('db.ssl') as boolean | undefined) ?? false,
    sslCa: config.get('db.sslCa') as string | undefined,
    logging: (config.get('db.logging') as boolean | undefined) ?? false,
  };
}
