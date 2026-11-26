import { authLogin, authSetup, authStatus } from './auth';
import { authenticate, unauthorized } from './session';
import { runBackup } from './backup';
import type { Env } from './db';
import { apiError, badRequest, json, readJson } from './http';
import { sync } from './sync';

async function withJson(request: Request, handler: (body: unknown) => Promise<Response>) {
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return badRequest('请求体不是合法 JSON');
  }
  return handler(body);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const route = request.method + ' ' + path;
    try {
      switch (route) {
        case 'GET /api/health':
          return json({ ok: true, time: Date.now() });
        case 'GET /api/auth/status':
          return await authStatus(env);
        case 'POST /api/auth/setup':
          return await withJson(request, (body) => authSetup(env, body));
        case 'POST /api/auth/login':
          return await withJson(request, (body) => authLogin(request, env, body));
      }

      if (path !== '/api/health' && !path.startsWith('/api/auth/')) {
        const session = await authenticate(request, env.DB, env.JWT_SECRET);
        if (!session) return unauthorized();
        if (route === 'POST /api/sync') return await withJson(request, (body) => sync(env.DB, body, session));
      }
      return apiError(404, 'not_found', '接口不存在');
    } catch (error) {
      console.error('API request failed', route, error);
      return apiError(500, 'internal', '服务器内部错误');
    }
  },

  async scheduled(_controller, env) {
    try {
      await runBackup(env);
    } catch (error) {
      console.error('Scheduled backup failed', error);
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;
