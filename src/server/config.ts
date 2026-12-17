import 'dotenv/config';
import { isAbsolute, resolve } from 'node:path';
import type { Configuration } from '../shared/contracts.ts';
import { z } from 'zod';
import { serverNetwork } from './network.ts';

export const { port, host, publicOrigin, authToken, accessOrigin } = serverNetwork(process.env);
export const desktopMode = process.env.NOD_DESKTOP === 'true';
export const ownerId = desktopMode
  ? z.uuid().parse(process.env.NOD_DESKTOP_OWNER_ID).toLowerCase()
  : 'local-development';
export const dataRoot = resolve(process.env.NOD_DATA_ROOT || '.local');
export const databaseUrl = process.env.DATABASE_URL || undefined;
export const webRoot = resolve(process.env.NOD_WEB_ROOT || 'dist/web');
export const desktopAccess = desktopMode
  ? { token: process.env.NOD_DESKTOP_AUTH_TOKEN || '' }
  : undefined;
if (
  desktopAccess &&
  (host !== '127.0.0.1' ||
    publicOrigin !== `http://127.0.0.1:${port}` ||
    !/^[A-Za-z0-9_-]{43,}$/.test(desktopAccess.token) ||
    !isAbsolute(process.env.NOD_DATA_ROOT || '') ||
    (process.env.NOD_WEB_ROOT !== undefined && !isAbsolute(process.env.NOD_WEB_ROOT)))
)
  throw new Error('Desktop runtime configuration is incomplete.');
const runtimeEnvironment = process.env.NOD_ENVIRONMENT || 'development';
export const developmentMode =
  runtimeEnvironment === 'development' && process.env.NODE_ENV === 'development';
export function configuration(overrides: Partial<Configuration> = {}): Configuration {
  return {
    provider: 'unconfigured',
    model: 'Unconfigured',
    llmReady: false,
    modelReconnect: false,
    integrationsReady: false,
    conversationResetEnabled:
      runtimeEnvironment === 'development' && process.env.NODE_ENV !== 'production',
    ...overrides,
  };
}

export const inferlabAuth = process.env.INFERLAB_AUTH_ORIGIN
  ? {
      origin: z
        .string()
        .url()
        .refine((value) => {
          const url = new URL(value);
          return (
            url.origin === value &&
            url.protocol === 'http:' &&
            ['localhost', '127.0.0.1'].includes(url.hostname) &&
            developmentMode
          );
        })
        .parse(process.env.INFERLAB_AUTH_ORIGIN),
      spaceId: z.uuid().parse(process.env.INFERLAB_SPACE_ID),
    }
  : undefined;

const captureMode = z.enum(['metadata', 'filtered']);
export const evaluationCapture = process.env.INFEREVAL_CAPTURE
  ? (() => {
      const mode = captureMode.parse(process.env.INFEREVAL_CAPTURE);
      const scope = z
        .object({ tenantId: z.string().min(1).max(512), spaceId: z.uuid() })
        .safeParse({
          tenantId: process.env.INFERLAB_TENANT_ID,
          spaceId: process.env.INFERLAB_SPACE_ID,
        });
      if (!scope.success) return undefined;
      return {
        mode,
        revision: process.env.INFEREVAL_CAPTURE_REVISION || `inferagent-local-${mode}`,
        directory: resolve(
          process.env.INFEREVAL_CAPTURE_DIRECTORY || resolve(dataRoot, 'infereval'),
        ),
        scope: scope.data,
      };
    })()
  : undefined;
