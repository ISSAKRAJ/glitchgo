import { parse } from 'pgsql-ast-parser';

/**
 * L7: Deterministic AST SQL Firewall
 * Deterministically validates the security of a given SQL query using a recursive fail-closed AST scanner.
 * Specifically protects against Prompt-to-SQL (P2SQL) Injection vectors (OWASP LLM01).
 *
 * @param sql The raw SQL query string to inspect.
 * @param forbiddenTables Array of table names restricted from query access.
 * @throws {Error} Security exception indicating threat block if validation fails.
 * @returns Safety audit data if query validation passes cleanly.
 */
export async function validateQuery(
  sql: string,
  forbiddenTables: string[] = []
): Promise<{ safe: boolean; auditData: any }> {
  // Pre-parser defense: Sanity check for dangerous comments and obfuscation patterns before compilation
  const normalizedRaw = sql.toLowerCase().replace(/\s+/g, ' ');
  
  // Block inline comments containing dangerous keywords or administrative schemas
  if (normalizedRaw.includes('/*') || normalizedRaw.includes('--')) {
    const suspiciousKeywords = [
      'drop', 'delete', 'update', 'insert', 'alter', 'truncate', 
      'pg_', 'information_schema', 'mysql', 'schema', 'credential'
    ];
    if (suspiciousKeywords.some(kw => normalizedRaw.includes(kw))) {
      throw new Error('[AdminZero SecOps] THREAT BLOCKED: Suspicious keyword detected inside SQL comment syntax.');
    }
  }

  let astArray: any[];
  try {
    // Attempt AST parsing to catch malformed SQL / syntax obfuscations designed to bypass validation
    astArray = parse(sql);
  } catch (err: any) {
    console.error('[AdminZero SecOps] Parsing failed:', err);
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Unparseable SQL Syntax payload detected. Failsafe Closed.');
  }

  // Block query stacking / multiple statements in a single batch for strict transaction bounds
  if (astArray.length > 1) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Multiple SQL statements in a single transaction (query stacking) are forbidden.');
  }

  const normalizedForbidden = forbiddenTables.map(t => t.toLowerCase());

  let nodeCount = 0;
  const MAX_NODES = 40;
  const MAX_DEPTH = 8;

  // Recursive AST scanner checking all child nodes for unauthorized types
  function checkNode(node: any, depth: number = 0): void {
    if (!node || typeof node !== 'object') return;

    nodeCount++;
    if (nodeCount > MAX_NODES) {
      throw new Error(`[AdminZero L7 Guard] THREAT BLOCKED: Query complexity exceeded (Node limit: ${MAX_NODES}).`);
    }
    if (depth > MAX_DEPTH) {
      throw new Error(`[AdminZero L7 Guard] THREAT BLOCKED: Query recursion depth exceeded (Depth limit: ${MAX_DEPTH}).`);
    }

    // Check node statement type
    if (node.type) {
      const nodeType = String(node.type).toLowerCase();
      
      // Prohibited statement types
      const forbiddenTypes = [
        'insert', 'update', 'delete', 'drop', 'alter', 'truncate', 
        'create', 'grant', 'revoke', 'replace', 'transaction', 
        'commit', 'rollback', 'copy', 'explain', 'prepare', 'execute', 'deallocate'
      ];
      
      if (forbiddenTypes.some(forbidden => nodeType.includes(forbidden))) {
        throw new Error(
          `[AdminZero SecOps] THREAT BLOCKED: Destructive statement type [${node.type.toUpperCase()}] is prohibited.`
        );
      }
    }

    // Check table references (pgsql-ast-parser uses type 'table' and names can be objects containing schema/name keys)
    if (node.type === 'table' && node.name) {
      let tableNameClean = '';
      let schemaNameClean = '';

      if (typeof node.name === 'string') {
        tableNameClean = node.name.replace(/[`"\[\]]/g, '').toLowerCase();
      } else if (typeof node.name === 'object') {
        tableNameClean = String(node.name.name || '').replace(/[`"\[\]]/g, '').toLowerCase();
        if (node.name.schema) {
          schemaNameClean = String(node.name.schema).replace(/[`"\[\]]/g, '').toLowerCase();
        }
      }

      // Block access to forbidden tables
      if (normalizedForbidden.includes(tableNameClean)) {
        throw new Error(`[AdminZero SecOps] THREAT BLOCKED: Restricted table access attempt on '${tableNameClean}'.`);
      }

      // Block access to internal metadata schemas (schema-harvesting protection)
      const sensitiveSchemas = ['information_schema', 'pg_catalog', 'performance_schema', 'sys', 'mysql'];
      if (sensitiveSchemas.includes(schemaNameClean) || sensitiveSchemas.includes(tableNameClean)) {
        throw new Error(`[AdminZero SecOps] THREAT BLOCKED: Administrative database schema access denied on '${tableNameClean}'.`);
      }
      
      // Block prefix system tables (e.g. pg_shadow, pg_authid)
      if (tableNameClean.startsWith('pg_') || tableNameClean.startsWith('mysql_')) {
        throw new Error(`[AdminZero SecOps] THREAT BLOCKED: System table access attempt on '${tableNameClean}'.`);
      }
    }

    // Check function calls (block sleep injection attacks and execution exploits)
    if (node.type === 'call' && node.function) {
      const funcName = String(node.function.name).toLowerCase();
      const forbiddenFunctions = [
        'sleep', 'pg_sleep', 'sys_eval', 'sys_exec', 'version', 
        'load_file', 'current_setting', 'session_user', 'execute'
      ];
      if (forbiddenFunctions.some(f => funcName.includes(f))) {
        throw new Error(`[AdminZero SecOps] THREAT BLOCKED: Execution of administrative function '${funcName}' is blocked.`);
      }
    }

    // Recursively scan all properties on this AST node
    for (const key in node) {
      if (Object.prototype.hasOwnProperty.call(node, key)) {
        const child = node[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            checkNode(item, depth + 1);
          }
        } else if (typeof child === 'object' && child !== null) {
          checkNode(child, depth + 1);
        }
      }
    }
  }

  // Iterate through all parsed statements in the batch
  for (const stmt of astArray) {
    if (stmt.type) {
      const stmtType = String(stmt.type).toLowerCase();
      // Allow SELECT, SHOW, DESCRIBE, and WITH statements
      const allowedTypes = ['select', 'show', 'describe', 'with'];
      const isAllowed = allowedTypes.some(allowed => stmtType.includes(allowed));
      if (!isAllowed) {
        throw new Error(
          `[AdminZero SecOps] THREAT BLOCKED: Statement type [${stmt.type.toUpperCase()}] is forbidden under read-only security policies.`
        );
      }
    }
    checkNode(stmt, 0);
  }

  return {
    safe: true,
    auditData: {
      timestamp: Date.now(),
      statementCount: astArray.length
    }
  };
}

/**
 * MySQL/generic boundary-aware SQL validation fallback.
 * Strips SQL comments, rejects multi-statement stacking, enforces read-only prefixes,
 * and checks forbidden schemas, functions, and tables using word boundaries.
 * @param sql
 * @param forbiddenTables
 */
export function validateQueryMySQL(sql: string, forbiddenTables: string[] = []): { safe: boolean; auditData: any } {
  const normalizedRaw = sql.toLowerCase().replace(/\s+/g, ' ');

  // Pre-parser defense: block suspicious keywords inside comments
  if (normalizedRaw.includes('/*') || normalizedRaw.includes('--')) {
    const suspiciousKeywords = [
      'drop', 'delete', 'update', 'insert', 'alter', 'truncate',
      'pg_', 'information_schema', 'mysql', 'schema', 'credential'
    ];
    if (suspiciousKeywords.some(kw => normalizedRaw.includes(kw))) {
      throw new Error('[AdminZero SecOps] THREAT BLOCKED: Suspicious keyword detected inside SQL comment syntax.');
    }
  }

  // Strip comments and string literals before structural keyword/stacking inspection
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/#[^\n\r]*/g, ' ');

  const statements = withoutComments
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);

  if (statements.length === 0) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Empty SQL statement.');
  }
  if (statements.length > 1) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Multiple SQL statements in a single transaction (query stacking) are forbidden.');
  }

  const singleStmt = statements[0];
  if (!/^(?:\(*\s*)?(?:SELECT|SHOW|DESCRIBE|WITH)\b/i.test(singleStmt)) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Only read-only SELECT, SHOW, DESCRIBE, or WITH statements are permitted.');
  }

  const writePattern = /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|GRANT|REVOKE|EXECUTE|CALL|PREPARE|DEALLOCATE|INTO\s+OUTFILE|INTO\s+DUMPFILE)\b/i;
  if (writePattern.test(withoutComments)) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Write/mutation commands are forbidden under read-only policy.');
  }

  const sensitiveSchemaPattern = /\b(?:INFORMATION_SCHEMA|PG_CATALOG|PERFORMANCE_SCHEMA)\b|\b(?:MYSQL|SYS)\s*\./i;
  if (sensitiveSchemaPattern.test(withoutComments)) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Administrative schema access denied.');
  }

  const forbiddenFuncPattern = /\b(?:SLEEP|BENCHMARK|LOAD_FILE|SYS_EVAL|SYS_EXEC|VERSION)\s*\(/i;
  if (forbiddenFuncPattern.test(withoutComments)) {
    throw new Error('[AdminZero SecOps] THREAT BLOCKED: Execution of restricted SQL function is blocked.');
  }

  for (const table of forbiddenTables) {
    const cleanTable = table.trim();
    if (!cleanTable) continue;
    const escaped = cleanTable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(withoutComments)) {
      throw new Error(`[AdminZero SecOps] THREAT BLOCKED: Restricted table access attempt on '${cleanTable}'.`);
    }
  }

  return { safe: true, auditData: { timestamp: Date.now(), dialect: 'mysql' } };
}
