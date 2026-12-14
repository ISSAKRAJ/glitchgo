import { supabase } from './supabase.js';
import { encrypt, decrypt } from './aes.js';
export async function saveWorkspace(teamId: string, botAccessToken: string, userId?: string): Promise<void> {
  const encryptedToken = encrypt(botAccessToken);
  const payload: any = { team_id: teamId.trim(), encrypted_bot_access_token: encryptedToken };
  if (userId) { payload.user_id = userId; }
  const { error } = await supabase.from('workspaces').upsert(payload, { onConflict: 'team_id' });
  if (error) { console.error('Error saving workspace to Supabase:', error); throw error; }
}
export async function getWorkspace(teamId: string) {
  const { data, error } = await supabase.from('workspaces').select('*').eq('team_id', teamId.trim()).single();
  if (error) { if (error.code === 'PGRST116') return null; console.error('Error fetching workspace detail from Supabase:', error); throw error; }
  return data;
}
export async function updateWorkspaceSubscription(teamId: string, stripeCustomerId: string, stripeSubscriptionId: string, tier: string, maxQueries: number): Promise<void> {
  const { error } = await supabase.from('workspaces').update({ stripe_customer_id: stripeCustomerId, stripe_subscription_id: stripeSubscriptionId, tier, max_queries: maxQueries }).eq('team_id', teamId.trim());
  if (error) { console.error('Error updating workspace subscription:', error); throw error; }
}
export async function resetWorkspaceSubscription(stripeSubscriptionId: string): Promise<void> {
  const { error } = await supabase.from('workspaces').update({ tier: 'free', max_queries: 30, query_count: 0 }).eq('stripe_subscription_id', stripeSubscriptionId);
  if (error) { console.error('Error resetting workspace subscription:', error); throw error; }
}
export async function incrementWorkspaceQueryCount(teamId: string, amount: number = 1): Promise<void> {
  const safeAmount = Math.max(0, Math.floor(amount));
  if (safeAmount === 0) return;

  if (safeAmount === 1) {
    const { error: rpcError } = await supabase.rpc('increment_query_count', { target_team_id: teamId.trim() });
    if (!rpcError) return;
    console.warn('RPC increment_query_count failed. Falling back to update...', rpcError);
  }

  const ws = await getWorkspace(teamId);
  if (!ws) throw new Error('Workspace not found for team: ' + teamId);
  const { error: updateError } = await supabase
    .from('workspaces')
    .update({ query_count: (ws.query_count || 0) + safeAmount })
    .eq('team_id', teamId.trim());
  if (updateError) {
    console.error('Error in query count increment:', updateError);
    throw updateError;
  }
}

/**
 * Validates database connection URLs against supported dialects and SSRF-sensitive hosts.
 */
export function validateDatabaseUrl(rawUrl: string): { valid: boolean; reason?: string } {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'Database URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Invalid database connection URL format.' };
  }

  const allowedProtocols = ['postgres:', 'postgresql:', 'mysql:'];
  if (!allowedProtocols.includes(parsed.protocol.toLowerCase())) {
    return { valid: false, reason: 'Unsupported database protocol. Use postgres://, postgresql://, or mysql://.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { valid: false, reason: 'Database URL is missing a hostname.' };
  }

  // Always block cloud instance metadata endpoints (AWS/GCP/Azure SSRF)
  if (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return { valid: false, reason: 'Connection to cloud metadata hosts is forbidden.' };
  }

  // Block loopback & RFC1918 private network addresses in production unless explicitly allowed
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PRIVATE_DB_URLS !== 'true') {
    const isPrivateIp =
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);

    if (isPrivateIp) {
      return { valid: false, reason: 'Private or loopback database hosts are blocked in production.' };
    }
  }

  return { valid: true };
}
export async function getWorkspaceToken(teamId: string): Promise<string | null> {
  const { data, error } = await supabase.from('workspaces').select('encrypted_bot_access_token').eq('team_id', teamId.trim()).single();
  if (error) { if (error.code === 'PGRST116') return null; console.error('Error fetching workspace token from Supabase:', error); throw error; }
  if (!data || !data.encrypted_bot_access_token) return null;
  return decrypt(data.encrypted_bot_access_token);
}

export async function checkUtrExists(utr: string): Promise<boolean> {
  const { data, error } = await supabase.from('workspaces').select('team_id').eq('stripe_subscription_id', utr.trim()).limit(1);
  if (error) { console.error('Error checking UTR uniqueness in Supabase:', error); throw error; }
  return data && data.length > 0;
}
export async function getAllWorkspaces() {
  const { data, error } = await supabase.from('workspaces').select('*').order('created_at', { ascending: false });
  if (error) { console.error('Error fetching workspaces list from Supabase:', error); throw error; }
  return data || [];
}
export async function adminUpdateWorkspace(teamId: string, updates: any): Promise<void> {
  const { error } = await supabase.from('workspaces').update(updates).eq('team_id', teamId.trim());
  if (error) { console.error('Error in adminUpdateWorkspace:', error); throw error; }
}
export async function logWorkspaceInstall(teamId: string): Promise<void> {
  const { error } = await supabase.from('workspaces').upsert({ team_id: teamId.trim(), installed_at: new Date().toISOString() }, { onConflict: 'team_id' });
  if (error) { console.error('Error in logWorkspaceInstall:', error); throw error; }
}
export async function logQueryStart(workspaceId: string, userPrompt: string): Promise<number | null> {
  const { data, error } = await supabase.from('query_logs').insert([{ workspace_id: workspaceId.trim(), user_prompt: userPrompt, status: 'pending' }]).select('id').single();
  if (error) { console.error('Error in logQueryStart:', error); throw error; }
  return data ? Number(data.id) : null;
}
export async function logQuerySuccess(queryId: number): Promise<void> {
  const { error } = await supabase.from('query_logs').update({ status: 'success' }).eq('id', queryId);
  if (error) { console.error('Error in logQuerySuccess:', error); throw error; }
}
export async function logQueryFailure(queryId: number): Promise<void> {
  const { error } = await supabase.from('query_logs').update({ status: 'failed' }).eq('id', queryId);
  if (error) { console.error('Error in logQueryFailure:', error); throw error; }
}
