// 콘티 카메라 규칙 저장: 데이터 폴더의 conti-rules.json (없으면 기본값)
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { contiRulesSchema, defaultContiRules, type ContiRules } from '../shared/conti';
import { formatZodError } from '../shared/schema';

export function loadContiRules(path: string): ContiRules {
  if (!existsSync(path)) return defaultContiRules();
  try {
    const r = contiRulesSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return r.success ? r.data : defaultContiRules();
  } catch {
    return defaultContiRules();
  }
}

export function registerContiRoutes(app: FastifyInstance, rulesPath: string) {
  app.get('/api/conti/rules', async () => loadContiRules(rulesPath));
  app.get('/api/conti/rules/default', async () => defaultContiRules());

  app.put('/api/conti/rules', async (req, reply) => {
    const r = contiRulesSchema.safeParse(req.body);
    if (!r.success) return reply.status(400).send({ error: formatZodError(r.error) });
    const tmp = `${rulesPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(r.data, null, 2), 'utf8');
    renameSync(tmp, rulesPath);
    return r.data;
  });
}
