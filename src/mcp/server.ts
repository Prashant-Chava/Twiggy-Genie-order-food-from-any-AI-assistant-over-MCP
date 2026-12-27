import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { pool } from '../db/pool.js';
import type { Clock } from '../domain/hours.js';
import type { Allergen, Diet } from '../domain/schemas.js';
import { registerMcpTools, type McpSessionRestrictions } from './tools.js';

export function createMcpHandler(clock?: Clock) {
  return async (req: Request, res: Response): Promise<void> => {
    const user = req.user!;

    let sessionRestrictions: McpSessionRestrictions | undefined;
    const sessionId = req.headers['x-session-id'];
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const sRes = await pool.query<{ extra_allergens: Allergen[]; tightened_diet: Diet | null; session_budget: number | null }>(
        'SELECT extra_allergens, tightened_diet, session_budget FROM chat_sessions WHERE id = $1 AND user_id = $2',
        [sessionId, user.id]
      );
      const row = sRes.rows[0];
      if (row) {
        sessionRestrictions = {
          extraAllergens: row.extra_allergens,
          tightenedDiet: row.tightened_diet ?? undefined,
          budgetLimit: row.session_budget ?? undefined
        };
      }
    }

    const server = new McpServer({
      name: 'twiggy-genie-mcp',
      version: '1.0.0'
    });
    registerMcpTools(server, user, clock, sessionRestrictions);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
