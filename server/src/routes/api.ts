import { Router, Request, Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { 
  getWorkspace, 
  getAllWorkspaces, 
  adminUpdateWorkspace,
  incrementWorkspaceQueryCount,
  validateDatabaseUrl
} from '../lib/db.js';
import { decryptIfEncrypted } from '../lib/aes.js';
import { getSuperAdminEmails } from '../lib/env.js';
import { scrubPII } from '../lib/pii-scrubber.js';
import { scanPrompt } from '../lib/prompt-firewall.js';
import { validateQuery, validateQueryMySQL } from '../lib/ast-firewall.js';
import { normalizeAndValidateInput } from '../lib/guards/input-normalizer.js';
import { checkBehavioralBan, recordThreat } from '../lib/guards/behavioral.js';
import { GoogleGenAI } from '@google/genai';
import pg from 'pg';
import mysql from 'mysql2/promise';

function scrubResultRows(rows: any): { rows: any; egressPiiScrubbed: boolean; egressPiiTypes: string[] } {
  if (!Array.isArray(rows)) return { rows, egressPiiScrubbed: false, egressPiiTypes: [] };
  const foundTypes = new Set<string>();
  let scrubbed = false;

  const cleaned = rows.map((row: any) => {
    if (!row || typeof row !== 'object') return row;
    const copy: Record<string, any> = { ...row };
    for (const key of Object.keys(copy)) {
      if (typeof copy[key] === 'string') {
        const res = scrubPII(copy[key]);
        if (res.count > 0) {
          scrubbed = true;
          res.detectedTypes.forEach((t) => foundTypes.add(t));
          copy[key] = res.sanitized;
        }
      }
    }
    return copy;
  });

  return { rows: cleaned, egressPiiScrubbed: scrubbed, egressPiiTypes: Array.from(foundTypes) };
}

function maskDbUrl(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  const decrypted = decryptIfEncrypted(rawUrl);
  try {
    const parsed = new URL(decrypted);
    if (parsed.password) parsed.password = '****';
    return parsed.toString();
  } catch {
    return '[ENCRYPTED CONNECTION]';
  }
}

// 5-minute schema cache per workspace+dialect+blockedTables to avoid extra DB round-trips
const schemaCache = new Map<string, { schemaText: string; fetchedAt: number }>();
const SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000;

async function introspectDatabaseSchema(
  dbUrl: string,
  dialect: string,
  blockedTables: string[]
): Promise<string> {
  const blockedSet = new Set(blockedTables.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const cacheKey = `${dialect}:${dbUrl}:${Array.from(blockedSet).sort().join(',')}`;
  const cached = schemaCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SCHEMA_CACHE_TTL_MS) {
    return cached.schemaText;
  }

  let rows: Array<{ table_name: string; column_name: string; data_type: string }> = [];
  let pgClient: InstanceType<typeof pg.Client> | null = null;
  let mysqlConn: Awaited<ReturnType<typeof mysql.createConnection>> | null = null;

  try {
    if (dialect === 'postgres') {
      const { Client } = pg;
      const isLocalDb = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
      pgClient = new Client({
        connectionString: dbUrl,
        connectionTimeoutMillis: 4000,
        query_timeout: 4000,
        statement_timeout: 4000,
        ssl: isLocalDb ? false : { rejectUnauthorized: process.env.DB_SSL_STRICT === 'true' }
      });
      await pgClient.connect();
      const res = await pgClient.query(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public'
         ORDER BY table_name, ordinal_position
         LIMIT 300;`
      );
      rows = res.rows || [];
    } else {
      mysqlConn = await mysql.createConnection({ uri: dbUrl, connectTimeout: 4000 });
      const [resRows] = await mysqlConn.execute(
        `SELECT table_name AS table_name, column_name AS column_name, data_type AS data_type
         FROM information_schema.columns
         WHERE table_schema = DATABASE()
         ORDER BY table_name, ordinal_position
         LIMIT 300;`
      );
      rows = Array.isArray(resRows) ? (resRows as any[]) : [];
    }
  } catch (err: any) {
    console.warn('[AdminZero] Schema introspection skipped:', err.message);
    return '';
  } finally {
    if (pgClient) await pgClient.end().catch(() => {});
    if (mysqlConn) await mysqlConn.end().catch(() => {});
  }

  const tablesMap = new Map<string, string[]>();
  for (const r of rows) {
    const tableName = String(r.table_name || '').trim();
    const colName = String(r.column_name || '').trim();
    const dataType = String(r.data_type || '').trim();
    if (!tableName || !colName || blockedSet.has(tableName.toLowerCase())) continue;
    if (!tablesMap.has(tableName)) tablesMap.set(tableName, []);
    tablesMap.get(tableName)!.push(`${colName} (${dataType})`);
  }

  const lines: string[] = [];
  for (const [table, cols] of tablesMap.entries()) {
    lines.push(`Table ${table}: ${cols.join(', ')}`);
  }

  const schemaText = lines.join('\n').slice(0, 4000);
  schemaCache.set(cacheKey, { schemaText, fetchedAt: Date.now() });
  return schemaText;
}

function resolveFeatureFlags(features: any, workspace: any) {
  const f = features && typeof features === 'object' ? features : {};
  const usePromptFirewall =
    f.use_prompt_firewall !== undefined ? f.use_prompt_firewall !== false : workspace.config_prompt !== false;
  const usePiiScrubber =
    f.use_pii_scrubber !== undefined ? f.use_pii_scrubber !== false : workspace.config_pii !== false;
  const useAstFirewall =
    f.use_ast_firewall !== undefined ? f.use_ast_firewall !== false : workspace.config_ast !== false;
  return { usePromptFirewall, usePiiScrubber, useAstFirewall };
}

async function resolveApiKeyAuth(
  req: Request,
  licenseKeyFromBody: any,
  auditEvent: any
): Promise<{ workspaceId?: string; apiKeyRecord?: any; errorStatus?: number; errorBody?: any }> {
  let apiKey = '';
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    apiKey = authHeader.substring(7).trim();
  } else if (licenseKeyFromBody) {
    apiKey = String(licenseKeyFromBody).trim();
  }

  if (!apiKey) {
    return {
      errorStatus: 401,
      errorBody: { error: 'Missing authentication credentials. Provide Bearer Token in Authorization header or license_key in body.' }
    };
  }

  if (apiKey.startsWith('az_sk_live_')) {
    const { data, error: keyErr } = await supabase
      .from('api_keys')
      .select('*')
      .eq('key_value', apiKey)
      .single();

    if (keyErr || !data) {
      logAuditEvent({ ...auditEvent, licenseKey: 'unknown', status: 'blocked', threatType: 'INVALID_API_KEY' });
      return { errorStatus: 401, errorBody: { error: 'Invalid or unregistered API Key.', code: 'INVALID_API_KEY' } };
    }

    if (data.status !== 'active') {
      logAuditEvent({ ...auditEvent, licenseKey: data.workspace_id, status: 'blocked', threatType: 'REVOKED_API_KEY' });
      return { errorStatus: 401, errorBody: { error: 'This API Key has been revoked.', code: 'REVOKED_API_KEY' } };
    }

    return { workspaceId: data.workspace_id, apiKeyRecord: data };
  }

  return { workspaceId: apiKey, apiKeyRecord: null };
}

export const apiRouter = Router();

// In-memory rate limiter: licenseKey → { count, windowStart }
const rateLimitMap = new Map<string, { count: number; windowStart: number }>();
const RATE_LIMIT_PER_MINUTE = 30;

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap.entries()) {
    if (now - entry.windowStart > 60_000) rateLimitMap.delete(key);
  }
}, 300000).unref();

function checkRateLimit(licenseKey: string) {
  const now = Date.now();
  const window = 60_000; // 1 minute
  const entry = rateLimitMap.get(licenseKey);

  if (!entry || now - entry.windowStart > window) {
    rateLimitMap.set(licenseKey, { count: 1, windowStart: now });
    return { allowed: true, remaining: RATE_LIMIT_PER_MINUTE - 1 };
  }

  if (entry.count >= RATE_LIMIT_PER_MINUTE) {
    return { allowed: false, remaining: 0 };
  }

  entry.count += 1;
  return { allowed: true, remaining: RATE_LIMIT_PER_MINUTE - entry.count };
}

async function logAuditEvent(event: any) {
  try {
    await supabase.from('query_logs').insert([{
      workspace_id: event.licenseKey,
      user_prompt: event.prompt?.substring(0, 1000),
      generated_sql: event.sql?.substring(0, 2000),
      status: event.status,
      threat_type: event.threatType || null,
      pii_detected: event.piiDetected || false,
      pii_types: event.piiTypes || [],
      execution_ms: event.executionMs || 0,
      rows_returned: event.rowsReturned || 0,
      created_at: new Date().toISOString()
    }]);
  } catch (err: any) {
    console.error('[AdminZero] Audit log write failed:', err.message);
  }
}

/**
 * Helper to authenticate Super Admin request
 */
async function authenticateSuperAdmin(req: Request): Promise<boolean> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
    const token = authHeader.split(' ')[1];
    
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return false;
    
    return getSuperAdminEmails().includes((user.email || '').toLowerCase());
  } catch (err) {
    return false;
  }
}

// --- DEMO RATE LIMITER ---
const demoRateLimitMap = new Map<string, { count: number; windowStart: number }>();
const DEMO_RATE_LIMIT = 5;

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of demoRateLimitMap.entries()) {
    if (now - entry.windowStart > 60_000) demoRateLimitMap.delete(key);
  }
}, 60000).unref();

function checkDemoRateLimit(ip: string) {
  const now = Date.now();
  const window = 60_000;
  const entry = demoRateLimitMap.get(ip);
  if (!entry || now - entry.windowStart > window) {
    demoRateLimitMap.set(ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= DEMO_RATE_LIMIT) return false;
  entry.count += 1;
  return true;
}

/**
 * POST /v1/demo/query
 * Public Sandbox Endpoint for GlitchGo Landing Page
 */
apiRouter.post('/v1/demo/query', async (req: Request, res: Response) => {
  const startTime = Date.now();
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    if (!checkDemoRateLimit(clientIp)) {
      return res.status(429).json({ error: 'Demo rate limit exceeded. Max 5 requests per minute.', code: 'RATE_LIMITED' });
    }

    const { prompt, features = {} } = req.body;
    const usePromptFirewall = features.use_prompt_firewall !== false;
    const usePiiScrubber = features.use_pii_scrubber !== false;
    const useAstFirewall = features.use_ast_firewall !== false;

    if (!prompt) return res.status(400).json({ error: 'Missing prompt.' });

    const banStatus = await checkBehavioralBan(`demo_${clientIp}`);
    if (banStatus.blocked) {
      return res.status(403).json({ error: banStatus.reason, code: 'BEHAVIORAL_HARD_BAN' });
    }

    const normResult = normalizeAndValidateInput(prompt);
    if (!normResult.safe) {
      recordThreat(`demo_${clientIp}`);
      return res.status(400).json({ error: normResult.reason, code: 'INPUT_OBFUSCATION_BLOCKED' });
    }
    const cleanPrompt = normResult.normalized;

    if (usePromptFirewall) {
      const promptScan = scanPrompt(cleanPrompt);
      if (!promptScan.safe) {
        recordThreat(`demo_${clientIp}`);
        return res.status(403).json({
          error: '[AdminZero Firewall] THREAT BLOCKED: Prompt injection attempt detected.',
          code: 'PROMPT_INJECTION',
          threatType: promptScan.threats[0].type,
          severity: promptScan.threats[0].severity
        });
      }
    }

    let sanitizedPrompt = cleanPrompt;
    let piiScrubbed = false;
    let piiTypesFound: string[] = [];
    if (usePiiScrubber) {
      const piiResult = scrubPII(cleanPrompt);
      sanitizedPrompt = piiResult.sanitized;
      piiScrubbed = piiResult.count > 0;
      piiTypesFound = piiResult.detectedTypes;
    }

    let generatedSQL = sanitizedPrompt;
    if (useAstFirewall) {
      const geminiKey = process.env.GEMINI_API_KEY;
      if (geminiKey) {
        try {
          const ai = new GoogleGenAI({ apiKey: geminiKey });
          const systemInstruction = `You are a secure postgres SQL compiler. Convert the user's natural language question into a safe, read-only SQL SELECT query. Rules:\n- Output ONLY the raw SQL. No markdown.\n- Only SELECT statements.`;
          const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: sanitizedPrompt,
            config: { systemInstruction }
          });
          generatedSQL = (response.text || '').trim().replace(/^```sql\s*/i, '').replace(/```$/, '').trim();
        } catch (e: any) {
           console.error('Gemini Demo Error:', e.message);
        }
      }
      
      try {
        await validateQuery(generatedSQL, []);
      } catch (firewallErr: any) {
        recordThreat(`demo_${clientIp}`);
        return res.status(403).json({ error: firewallErr.message, code: 'AST_FIREWALL_BLOCKED', sql: generatedSQL });
      }
    }

    return res.status(200).json({
      status: 'success',
      sql: generatedSQL,
      data: [{ message: 'WAF Passed! (Execution skipped in Demo Mode)' }],
      meta: {
        executionMs: Date.now() - startTime,
        piiScrubbed,
        piiTypesFound
      }
    });

  } catch (err: any) {
    return res.status(500).json({ error: 'Internal demo server error.' });
  }
});

/**
 * POST /v1/query
 * AdminZero Cloud API Gateway for Render
 */
apiRouter.post('/v1/query', async (req: Request, res: Response) => {
  const startTime = Date.now();
  const auditEvent = { status: 'unknown', prompt: '', sql: '', piiDetected: false, piiTypes: [] as string[], licenseKey: '', threatType: '', executionMs: 0, rowsReturned: 0 };

  try {
    const {
      prompt,
      license_key,
      db_url,
      db_dialect,
      blocked_tables = [],
      mode = 'sql',
      features = {},
      schema
    } = req.body;

    // ── 0. Authentication Resolution ─────────────────────────────────────
    const authRes = await resolveApiKeyAuth(req, license_key, auditEvent);
    if (authRes.errorStatus) {
      return res.status(authRes.errorStatus).json(authRes.errorBody);
    }
    if (!prompt) {
      return res.status(400).json({ error: 'Missing prompt in request body.' });
    }

    const workspaceId = authRes.workspaceId!;
    const apiKeyRecord = authRes.apiKeyRecord;

    auditEvent.licenseKey = workspaceId;
    auditEvent.prompt = prompt;

    // ── L1. Rate Limiting & Workspace Quota ──────────────────────────────
    const rateCheck = checkRateLimit(workspaceId);
    if (!rateCheck.allowed) {
      logAuditEvent({ ...auditEvent, status: 'rate_limited', threatType: 'RATE_LIMIT_EXCEEDED' });
      res.set('X-RateLimit-Remaining', '0');
      res.set('X-RateLimit-Reset', '60');
      return res.status(429).json({ error: 'Rate limit exceeded. Maximum 30 requests per minute.', code: 'RATE_LIMITED' });
    }
    res.set('X-RateLimit-Remaining', String(rateCheck.remaining));

    // ── L2. Behavioral Ban Pre-Check ─────────────────────────────────────
    const banStatus = await checkBehavioralBan(workspaceId);
    if (banStatus.blocked) {
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'BEHAVIORAL_HARD_BAN' });
      return res.status(403).json({ error: banStatus.reason, code: 'BEHAVIORAL_HARD_BAN' });
    }

    // ── L3. Input Normalization (Length, Homoglyphs, Encoding) ───────────
    const normResult = normalizeAndValidateInput(prompt);
    if (!normResult.safe) {
      recordThreat(workspaceId); // Track malicious evasion attempt
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'INPUT_OBFUSCATION' });
      return res.status(400).json({ error: normResult.reason, code: 'INPUT_OBFUSCATION_BLOCKED' });
    }
    const cleanPrompt = normResult.normalized;

    // ── 2. Workspace Validation + Feature Flags + Credit Check ───────────
    const workspace = await getWorkspace(workspaceId);
    if (!workspace) {
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'INVALID_LICENSE' });
      return res.status(401).json({ error: 'Invalid or unregistered workspace.', code: 'INVALID_LICENSE' });
    }

    // Update last_used_at in the background (non-blocking)
    if (apiKeyRecord) {
      supabase
        .from('api_keys')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', apiKeyRecord.id)
        .then(({ error }) => {
          if (error) console.error('Error updating last_used_at for api_key:', error);
        });
    }

    const { usePromptFirewall, usePiiScrubber, useAstFirewall } = resolveFeatureFlags(features, workspace);
    const queryCost = 1 + (usePiiScrubber ? 1 : 0) + (usePromptFirewall ? 1 : 0) + (useAstFirewall ? 2 : 0);

    const creditsUsed = workspace.query_count || 0;
    const creditsMax = workspace.max_queries || 500;
    if (creditsUsed + queryCost > creditsMax) {
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'QUOTA_EXCEEDED' });
      return res.status(402).json({ error: `Insufficient compute credits. Request requires ${queryCost} credits, but only ${creditsMax - creditsUsed} remaining.`, code: 'QUOTA_EXCEEDED' });
    }

    // ── L4. Prompt Injection Firewall ────────────────────────────────────
    if (usePromptFirewall) {
      const promptScan = scanPrompt(cleanPrompt);
      if (!promptScan.safe) {
        recordThreat(workspaceId); // Track prompt injection attempt
        const topThreat = promptScan.threats[0];
        logAuditEvent({
          ...auditEvent,
          status: 'blocked',
          threatType: `PROMPT_INJECTION:${topThreat.type}`
        });
        return res.status(403).json({
          error: '[AdminZero Firewall] THREAT BLOCKED: Prompt injection attempt detected.',
          code: 'PROMPT_INJECTION',
          threatType: topThreat.type,
          severity: topThreat.severity,
          riskScore: promptScan.riskScore
        });
      }
    }

    // ── L5. PII Scrubber ─────────────────────────────────────────────────
    let sanitizedPrompt = cleanPrompt;
    let piiScrubbed = false;
    let piiTypesFound: string[] = [];
    if (usePiiScrubber) {
      const piiResult = scrubPII(cleanPrompt);
      sanitizedPrompt = piiResult.sanitized;
      piiScrubbed = piiResult.count > 0;
      piiTypesFound = piiResult.detectedTypes;
      auditEvent.piiDetected = piiScrubbed;
      auditEvent.piiTypes = piiTypesFound;
    }

    // ── 5. Resolve DB connection ─────────────────────────────────────────
    const resolvedDbUrl = db_url ? String(db_url).trim() : decryptIfEncrypted(workspace.db_url || '');
    const resolvedDialect = db_dialect || workspace.db_dialect || 'postgres';
    const resolvedBlockedTables = blocked_tables.length > 0
      ? blocked_tables
      : (workspace.blocked_tables || '').split(',').map((t: string) => t.trim()).filter(Boolean);

    if (!resolvedDbUrl) {
      return res.status(400).json({ error: 'No database URL configured.', code: 'NO_DB_URL' });
    }

    const dbUrlCheck = validateDatabaseUrl(resolvedDbUrl);
    if (!dbUrlCheck.valid) {
      return res.status(400).json({ error: dbUrlCheck.reason || 'Invalid database URL.', code: 'INVALID_DB_URL' });
    }

    // ── L6. Text-to-SQL via Gemini (with Schema Introspection) ──────────
    let generatedSQL = sanitizedPrompt; 

    const geminiKey = process.env.GEMINI_API_KEY;
    if (geminiKey && mode === 'sql') {
      try {
        const schemaContext =
          typeof schema === 'string' && schema.trim()
            ? schema.trim().slice(0, 4000)
            : await introspectDatabaseSchema(resolvedDbUrl, resolvedDialect, resolvedBlockedTables);

        const ai = new GoogleGenAI({ apiKey: geminiKey });
        const schemaSection = schemaContext
          ? `\nDatabase Schema (use ONLY these exact tables and columns):\n${schemaContext}\n`
          : '';
        const systemInstruction = `You are a secure ${resolvedDialect} SQL compiler. 
Convert the user's natural language question into a safe, read-only SQL SELECT query.${schemaSection}
Rules:
- Output ONLY the raw SQL. No markdown, no backticks, no explanation.
- Only SELECT statements are allowed.
- Never generate INSERT, UPDATE, DELETE, DROP, ALTER, TRUNCATE, or GRANT statements.
- If the question cannot be answered with a SELECT, respond with: SELECT 'Query not allowed' as error;`;

        const response = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: sanitizedPrompt,
          config: { systemInstruction }
        });

        generatedSQL = (response.text || '').trim().replace(/^```sql\s*/i, '').replace(/```$/, '').trim();
      } catch (geminiErr: any) {
        console.error('[AdminZero] Gemini error:', geminiErr.message);
      }
    }

    auditEvent.sql = generatedSQL;

    // ── L7. Deterministic AST SQL Firewall ───────────────────────────────
    if (useAstFirewall) {
      try {
        if (resolvedDialect === 'postgres') {
          await validateQuery(generatedSQL, resolvedBlockedTables);
        } else {
          validateQueryMySQL(generatedSQL, resolvedBlockedTables);
        }
      } catch (firewallErr: any) {
        recordThreat(workspaceId); // Track AST violation
        logAuditEvent({
          ...auditEvent,
          status: 'blocked',
          threatType: 'AST_FIREWALL',
          executionMs: Date.now() - startTime
        });
        adminUpdateWorkspace(workspaceId, { threats_blocked: (workspace.threats_blocked || 0) + 1 })
          .catch((err) => console.error('[AdminZero] Failed to increment threats_blocked:', err));
        return res.status(403).json({ error: firewallErr.message, code: 'AST_FIREWALL_BLOCKED', sql: generatedSQL });
      }
    }

    // ── 8. Database Execution ────────────────────────────────────────────
    let queryResult: any = [];
    let pgClient: InstanceType<typeof pg.Client> | null = null;
    let mysqlConn: Awaited<ReturnType<typeof mysql.createConnection>> | null = null;
    try {
      if (resolvedDialect === 'postgres') {
        const { Client } = pg;
        const isLocalDb = resolvedDbUrl.includes('localhost') || resolvedDbUrl.includes('127.0.0.1');
        pgClient = new Client({
          connectionString: resolvedDbUrl,
          connectionTimeoutMillis: 8000,
          query_timeout: 8000,
          statement_timeout: 8000,
          ssl: isLocalDb
            ? false
            : { rejectUnauthorized: process.env.DB_SSL_STRICT === 'true' }
        });
        await pgClient.connect();
        const dbRes = await pgClient.query(generatedSQL);
        queryResult = dbRes.rows;
      } else {
        mysqlConn = await mysql.createConnection({
          uri: resolvedDbUrl,
          connectTimeout: 8000
        });
        const [rows] = await mysqlConn.execute(generatedSQL);
        queryResult = rows;
      }
    } catch (dbErr: any) {
      logAuditEvent({
        ...auditEvent,
        status: 'db_error',
        threatType: 'DB_EXECUTION_ERROR',
        executionMs: Date.now() - startTime
      });
      return res.status(500).json({ error: `Database execution failed: ${dbErr.message}`, code: 'DB_ERROR', sql: generatedSQL });
    } finally {
      if (pgClient) {
        await pgClient.end().catch(() => {});
      }
      if (mysqlConn) {
        await mysqlConn.end().catch(() => {});
      }
    }

    // ── 8b. Outbound Egress PII Scrubbing (L5) ───────────────────────────
    let egressPiiScrubbed = false;
    let egressPiiTypes: string[] = [];
    if (usePiiScrubber) {
      const egressResult = scrubResultRows(queryResult);
      queryResult = egressResult.rows;
      egressPiiScrubbed = egressResult.egressPiiScrubbed;
      egressPiiTypes = egressResult.egressPiiTypes;
      if (egressPiiScrubbed) {
        auditEvent.piiDetected = true;
        auditEvent.piiTypes = Array.from(new Set([...auditEvent.piiTypes, ...egressPiiTypes]));
      }
    }

    const executionMs = Date.now() - startTime;

    // ── 9. Deduct Credit + Log Success ──────────────────────────────────
    incrementWorkspaceQueryCount(workspaceId, queryCost)
      .catch((err) => console.error('[AdminZero] Failed to deduct query credits:', err));

    logAuditEvent({
      ...auditEvent,
      status: 'success',
      executionMs,
      rowsReturned: Array.isArray(queryResult) ? queryResult.length : 1
    });

    res.set('X-AdminZero-Credits-Remaining', String(creditsMax - creditsUsed - queryCost));
    res.set('X-AdminZero-PII-Scrubbed', String(piiScrubbed || egressPiiScrubbed));

    // ── 10. Return Response ──────────────────────────────────────────────
    return res.status(200).json({
      status: 'success',
      sql: generatedSQL,
      data: queryResult,
      meta: {
        rowsReturned: Array.isArray(queryResult) ? queryResult.length : 1,
        executionMs,
        creditsUsed: creditsUsed + queryCost,
        creditsRemaining: creditsMax - creditsUsed - queryCost,
        piiScrubbed: piiScrubbed || egressPiiScrubbed,
        piiTypesFound: Array.from(new Set([...piiTypesFound, ...egressPiiTypes])),
        queryCost: queryCost,
        rateLimit: { remaining: rateCheck.remaining, resetInSeconds: 60 }
      }
    });

  } catch (err: any) {
    console.error('[AdminZero /v1/query] Unhandled error:', err);
    logAuditEvent({ ...auditEvent, status: 'error', threatType: 'INTERNAL_ERROR' });
    return res.status(500).json({ error: 'Internal server error.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/v1/query/vector
 * Guarded Vector DB / RAG query sanitizer (runs L1-L5: Auth, Rate Limit, Behavioral, Normalizer, Prompt WAF, PII Scrubber).
 */
apiRouter.post('/v1/query/vector', async (req: Request, res: Response) => {
  const startTime = Date.now();
  const auditEvent = { status: 'unknown', prompt: '', sql: '', piiDetected: false, piiTypes: [] as string[], licenseKey: '', threatType: '', executionMs: 0, rowsReturned: 0 };

  try {
    const { query, prompt, collection = 'default', top_k = 10, license_key, features = {} } = req.body;
    const rawQuery = query || prompt;

    const authRes = await resolveApiKeyAuth(req, license_key, auditEvent);
    if (authRes.errorStatus) {
      return res.status(authRes.errorStatus).json(authRes.errorBody);
    }
    if (!rawQuery || typeof rawQuery !== 'string') {
      return res.status(400).json({ error: 'Missing query in request body.' });
    }

    const workspaceId = authRes.workspaceId!;
    const apiKeyRecord = authRes.apiKeyRecord;
    auditEvent.licenseKey = workspaceId;
    auditEvent.prompt = rawQuery;

    // L1: Rate limiting
    const rateCheck = checkRateLimit(workspaceId);
    if (!rateCheck.allowed) {
      logAuditEvent({ ...auditEvent, status: 'rate_limited', threatType: 'RATE_LIMIT_EXCEEDED' });
      res.set('X-RateLimit-Remaining', '0');
      res.set('X-RateLimit-Reset', '60');
      return res.status(429).json({ error: 'Rate limit exceeded. Maximum 30 requests per minute.', code: 'RATE_LIMITED' });
    }
    res.set('X-RateLimit-Remaining', String(rateCheck.remaining));

    // L2: Behavioral guard
    const banStatus = await checkBehavioralBan(workspaceId);
    if (banStatus.blocked) {
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'BEHAVIORAL_HARD_BAN' });
      return res.status(403).json({ error: banStatus.reason, code: 'BEHAVIORAL_HARD_BAN' });
    }

    // L3: Input normalizer
    const normResult = normalizeAndValidateInput(rawQuery);
    if (!normResult.safe) {
      recordThreat(workspaceId);
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'INPUT_OBFUSCATION' });
      return res.status(400).json({ error: normResult.reason, code: 'INPUT_OBFUSCATION_BLOCKED' });
    }
    const cleanQuery = normResult.normalized;

    // Workspace + credit quota check
    const workspace = await getWorkspace(workspaceId);
    if (!workspace) {
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'INVALID_LICENSE' });
      return res.status(401).json({ error: 'Invalid or unregistered workspace.', code: 'INVALID_LICENSE' });
    }

    if (apiKeyRecord) {
      supabase
        .from('api_keys')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', apiKeyRecord.id)
        .then(({ error }) => {
          if (error) console.error('Error updating last_used_at for api_key:', error);
        });
    }

    const { usePromptFirewall, usePiiScrubber } = resolveFeatureFlags(features, workspace);
    const queryCost = 1 + (usePromptFirewall ? 1 : 0) + (usePiiScrubber ? 1 : 0);

    const creditsUsed = workspace.query_count || 0;
    const creditsMax = workspace.max_queries || 500;
    if (creditsUsed + queryCost > creditsMax) {
      logAuditEvent({ ...auditEvent, status: 'blocked', threatType: 'QUOTA_EXCEEDED' });
      return res.status(402).json({ error: `Insufficient compute credits. Request requires ${queryCost} credits, but only ${creditsMax - creditsUsed} remaining.`, code: 'QUOTA_EXCEEDED' });
    }

    // L4: Prompt injection firewall
    if (usePromptFirewall) {
      const promptScan = scanPrompt(cleanQuery);
      if (!promptScan.safe) {
        recordThreat(workspaceId);
        const topThreat = promptScan.threats[0];
        logAuditEvent({ ...auditEvent, status: 'blocked', threatType: `PROMPT_INJECTION:${topThreat.type}` });
        return res.status(403).json({
          error: '[AdminZero Firewall] THREAT BLOCKED: Prompt injection attempt detected.',
          code: 'PROMPT_INJECTION',
          threatType: topThreat.type,
          severity: topThreat.severity,
          riskScore: promptScan.riskScore
        });
      }
    }

    // L5: PII scrubber
    let sanitizedQuery = cleanQuery;
    let piiScrubbed = false;
    let piiTypesFound: string[] = [];
    if (usePiiScrubber) {
      const piiResult = scrubPII(cleanQuery);
      sanitizedQuery = piiResult.sanitized;
      piiScrubbed = piiResult.count > 0;
      piiTypesFound = piiResult.detectedTypes;
      auditEvent.piiDetected = piiScrubbed;
      auditEvent.piiTypes = piiTypesFound;
    }

    const executionMs = Date.now() - startTime;
    incrementWorkspaceQueryCount(workspaceId, queryCost)
      .catch((err) => console.error('[AdminZero] Failed to deduct vector credits:', err));

    logAuditEvent({
      ...auditEvent,
      sql: `[VECTOR:${collection}]`,
      status: 'success',
      executionMs,
      rowsReturned: 0
    });

    res.set('X-AdminZero-Credits-Remaining', String(creditsMax - creditsUsed - queryCost));
    res.set('X-AdminZero-PII-Scrubbed', String(piiScrubbed));

    return res.status(200).json({
      status: 'success',
      sanitizedQuery,
      collection,
      top_k,
      meta: {
        executionMs,
        creditsUsed: creditsUsed + queryCost,
        creditsRemaining: creditsMax - creditsUsed - queryCost,
        piiScrubbed,
        piiTypesFound,
        queryCost,
        rateLimit: { remaining: rateCheck.remaining, resetInSeconds: 60 }
      }
    });
  } catch (err: any) {
    console.error('[AdminZero /v1/query/vector] Unhandled error:', err);
    logAuditEvent({ ...auditEvent, status: 'error', threatType: 'INTERNAL_ERROR' });
    return res.status(500).json({ error: 'Internal server error.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/v1/license/sync
 * Syncs usage credits and threat metrics from downloadable local agents.
 */
apiRouter.post('/v1/license/sync', async (req: Request, res: Response) => {
  try {
    const { licenseKey, queryCountIncrement, threatsBlockedIncrement } = req.body;

    if (!licenseKey || typeof licenseKey !== 'string') {
      return res.status(400).json({ active: false, error: 'Missing licenseKey parameter.' });
    }

    const increment = Number(queryCountIncrement) || 0;
    const threatsInc = Number(threatsBlockedIncrement) || 0;
    if (
      !Number.isInteger(increment) ||
      !Number.isInteger(threatsInc) ||
      increment < 0 ||
      increment > 50 ||
      threatsInc < 0 ||
      threatsInc > 50
    ) {
      return res.status(400).json({ active: false, error: 'Increment values must be integers between 0 and 50.' });
    }

    // 1. Fetch license workspace details
    const ws = await getWorkspace(licenseKey);
    if (!ws) {
      return res.status(404).json({ active: false, error: 'License key not registered.' });
    }

    // Optional Bearer API Key verification when provided
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const apiKey = authHeader.substring(7).trim();
      const { data: keyData, error: keyErr } = await supabase
        .from('api_keys')
        .select('workspace_id, status')
        .eq('key_value', apiKey)
        .single();
      if (keyErr || !keyData || keyData.status !== 'active' || keyData.workspace_id !== licenseKey.trim()) {
        return res.status(401).json({ active: false, error: 'Invalid API key for this workspace.' });
      }
    }

    // 2. Increment query counts
    const newQueryCount = (ws.query_count || 0) + increment;
    if (increment > 0) {
      await incrementWorkspaceQueryCount(licenseKey, increment);
    }

    // 3. Log query telemetry logs
    if (threatsInc > 0) {
      await supabase.from('query_logs').insert([{
        workspace_id: licenseKey,
        user_prompt: `Blocked ${threatsInc} malicious P2SQL injection attempts locally.`,
        status: 'failed'
      }]);
    } else if (increment > 0) {
      await supabase.from('query_logs').insert([{
        workspace_id: licenseKey,
        user_prompt: `Processed ${increment} database transactions safely.`,
        status: 'success'
      }]);
    }

    // 4. Calculate limit status
    const active = newQueryCount < (ws.max_queries || 500);
    const creditsRemaining = Math.max(0, (ws.max_queries || 500) - newQueryCount);

    return res.status(200).json({
      active,
      creditsRemaining,
      tier: ws.tier
    });

  } catch (err: any) {
    console.error('Error syncing license:', err);
    return res.status(500).json({ active: false, error: err.message || 'License sync failed.' });
  }
});

/**
 * GET /api/admin/workspaces
 * Restricted to super admin: retrieves all client licenses with user emails mapped.
 */
apiRouter.get('/admin/workspaces', async (req: Request, res: Response) => {
  try {
    const isAuthorized = await authenticateSuperAdmin(req);
    if (!isAuthorized) {
      return res.status(403).json({ success: false, error: 'Access Denied: Super Admin authentication failed.' });
    }

    // 1. Fetch all workspaces
    const workspaces = await getAllWorkspaces();

    // 2. Fetch all user profile details
    const { data: usersData, error: usersError } = await supabase.auth.admin.listUsers();
    const users = usersData?.users || [];
    if (usersError) {
      console.warn('Auth admin listUsers failed, returning workspaces without emails:', usersError);
    }

    // 3. Fetch all API keys
    const { data: allKeys, error: keysError } = await supabase
      .from('api_keys')
      .select('*');
    if (keysError) {
      console.warn('Failed to fetch api keys for admin view:', keysError);
    }

    const mapped = workspaces.map(ws => {
      const matchedUser = users?.find((u: any) => u.id === ws.user_id);
      const wsKeys = (allKeys || []).filter((k: any) => k.workspace_id === ws.team_id);
      
      return {
        ...ws,
        db_url: maskDbUrl(ws.db_url),
        email: matchedUser ? matchedUser.email : 'Unknown / Deleted User',
        last_sign_in_at: matchedUser ? matchedUser.last_sign_in_at : null,
        user_created_at: matchedUser ? matchedUser.created_at : null,
        api_keys: wsKeys.map((k: any) => ({
          name: k.name,
          key_value: k.key_value,
          status: k.status,
          created_at: k.created_at
        }))
      };
    });

    return res.status(200).json({ success: true, workspaces: mapped });

  } catch (err: any) {
    console.error('Error fetching admin workspaces:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal Server Error' });
  }
});

/**
 * POST /api/admin/workspaces/update
 * Restricted to super admin: updates quotas and tiers.
 */
apiRouter.post('/admin/workspaces/update', async (req: Request, res: Response) => {
  try {
    const isAuthorized = await authenticateSuperAdmin(req);
    if (!isAuthorized) {
      return res.status(403).json({ success: false, error: 'Access Denied: Super Admin authentication failed.' });
    }

    const { teamId, tier, maxQueries, queryCount } = req.body;
    if (!teamId) {
      return res.status(400).json({ success: false, error: 'Missing teamId parameter.' });
    }

    await adminUpdateWorkspace(teamId, {
      tier,
      max_queries: Number(maxQueries),
      query_count: Number(queryCount)
    });

    return res.status(200).json({ success: true });

  } catch (err: any) {
    console.error('Error updating admin workspace:', err);
    return res.status(500).json({ success: false, error: err.message || 'Internal Server Error' });
  }
});

/**
 * GET /v1/logs
 * Returns full query audit logs for a license key, or a CSV if format=csv
 */
apiRouter.get('/v1/logs', async (req: Request, res: Response) => {
  try {
    let licenseKey = req.query.license_key as string;
    const authHeader = req.headers.authorization;
    let apiKey = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      apiKey = authHeader.substring(7).trim();
    }

    let workspaceId = '';
    if (apiKey && apiKey.startsWith('az_sk_live_')) {
      const { data, error: keyErr } = await supabase
        .from('api_keys')
        .select('workspace_id, status')
        .eq('key_value', apiKey)
        .single();
      if (!keyErr && data && data.status === 'active') {
        workspaceId = data.workspace_id;
      }
    } else if (licenseKey) {
      workspaceId = licenseKey;
    }

    if (!workspaceId) {
      return res.status(401).json({ error: 'Missing or invalid authentication. Provide Bearer Token or license_key query param.' });
    }

    const workspace = await getWorkspace(workspaceId);
    if (!workspace) {
      return res.status(401).json({ error: 'Invalid or unregistered workspace.' });
    }

    const format = req.query.format as string;
    const status = req.query.status as string;
    const threatType = req.query.threat_type as string;
    const piiOnly = req.query.pii_only === 'true';
    const limit = Math.min(parseInt((req.query.limit as string) || '50'), 1000);
    const offset = parseInt((req.query.offset as string) || '0');

    let query = supabase
      .from('query_logs')
      .select('*', { count: 'exact' })
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) query = query.eq('status', status);
    if (threatType) query = query.eq('threat_type', threatType);
    if (piiOnly) query = query.eq('pii_detected', true);

    const { data: logs, error: logsError, count } = await query;

    if (logsError) {
      return res.status(500).json({ error: 'Failed to fetch logs.' });
    }

    if (format === 'csv') {
      const headers = ['Timestamp', 'Prompt', 'SQL', 'Status', 'Threat Type', 'PII Detected', 'PII Types', 'Rows', 'Exec Ms'];
      const rows = (logs || []).map(l => [
        l.created_at,
        `"${(l.user_prompt || '').replace(/"/g, "'")}"`,
        `"${(l.generated_sql || '').replace(/"/g, "'")}"`,
        l.status,
        l.threat_type || '',
        l.pii_detected ? 'YES' : 'NO',
        (l.pii_types || []).join(';'),
        l.rows_returned || 0,
        l.execution_ms || 0
      ]);

      const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="adminzero-audit-${workspaceId}-${Date.now()}.csv"`);
      return res.send(csv);
    }

    return res.status(200).json({ logs: logs || [], total: count || 0 });

  } catch (err) {
    console.error('[AdminZero /v1/logs] Error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

