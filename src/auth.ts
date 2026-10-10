import { AuthorizationError, CimdFetchError, type OAuthHelpers, type ConsentDescription } from '@cloudflare/workers-oauth-provider';

export const SCOPE = 'huckleberry';
export interface AuthEnv {
  HUCKLEBERRY_EMAIL: string;
  HUCKLEBERRY_PASSWORD: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  OAUTH_ORIGIN: string;
  AUTH_RATE_LIMIT: RateLimit;
  LOGIN_RATE_LIMIT: RateLimit;
}
export async function fingerprint(email: string, password: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([email.trim().toLowerCase(), password])));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
function equal(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
const escape = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
function page(details: ConsentDescription, handle: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect Huckleberry</title>
  <style>body{font:16px system-ui;background:#f5f5f2;color:#20251f;margin:0;padding:32px 20px}main{max-width:440px;margin:5vh auto;background:white;padding:28px;border-radius:16px}h1{font-size:26px}label{display:block;margin:18px 0 6px}input{box-sizing:border-box;width:100%;font:inherit;padding:12px;border:1px solid #bbb;border-radius:8px}button{font:inherit;padding:12px 18px;margin:20px 8px 0 0;border-radius:8px;border:1px solid #aaa;cursor:pointer}button[value=approve]{background:#254932;color:white}</style>
  <main><h1>Connect Huckleberry</h1><p><strong>${escape(details.clientName)}</strong> is asking to read and manage your children’s tracking records, including deleting records.</p>
  <p>Access will return to <strong>${escape(details.redirectHost)}</strong>.</p>
  <p>${details.clientDomain ? `Client identity: ${escape(details.clientDomain)}.` : 'This client’s name is self-reported. Check the return address before continuing.'}</p>
  ${details.redirectIsLoopback ? '<p>This connects an app on your computer. Continue only if you started this connection.</p>' : ''}
  <p>Sign in with the Huckleberry account configured for this private server.</p>
  <form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(handle)}">
  <label for="email">Huckleberry email</label><input id="email" name="email" type="email" autocomplete="username" required maxlength="320">
  <label for="password">Huckleberry password</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="1024">
  <button name="decision" value="approve">Sign in and allow</button><button name="decision" value="deny" formnovalidate>Cancel</button></form></main></html>`;
}
function localError(message: string, status = 400): Response {
  return new Response(message, {status, headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'}});
}
export const authHandler = {
  async fetch(request: Request, env: AuthEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') return localError('Huckleberry MCP is running. Connect using /mcp and OAuth.',200);
    if (url.pathname !== '/authorize') return localError('Not found',404);
    const oauth = env.OAUTH_PROVIDER;
    let stage = 'validate_form';
    const logFailure = (status: number, reason: string, description?: string) => {
      // Log only selected diagnostics, never the request, error object or form.
      let safeDescription = description;
      for (const secret of [env.HUCKLEBERRY_EMAIL, env.HUCKLEBERRY_PASSWORD]) {
        if (secret && safeDescription) safeDescription = safeDescription.replaceAll(secret, '[redacted]');
      }
      console.warn(JSON.stringify({event:'oauth_authorization_failed',method:request.method,stage,status,reason,description:safeDescription?.slice(0,240),rayId:request.headers.get('CF-Ray')}));
    };
    const fail = (message: string, status = 400, reason = 'invalid_form') => {
      logFailure(status,reason);
      return localError(message,status);
    };
    try {
      if (request.method === 'GET') {
        stage = 'parse_authorization_request';
        const authRequest = await oauth.parseAuthRequest(request);
        if (authRequest.scope.some(s => s !== SCOPE && s !== 'offline_access')) return fail('Unsupported scope',400,'unsupported_scope');
        stage = 'describe_consent';
        const details = await oauth.describeConsent(authRequest);
        stage = 'begin_consent';
        const consent = await oauth.beginConsent(authRequest);
        consent.headers.set('Content-Type','text/html; charset=utf-8');
        // no-referrer makes native form POSTs send Origin: null in browsers.
        // Keep the same-origin POST verifiable without leaking OAuth query data cross-origin.
        consent.headers.set('Referrer-Policy','same-origin');
        // Chromium also applies form-action to the POST's redirect chain.
        // Permit only the origin of the callback already validated by OAuth.
        const callbackOrigin = new URL(details.redirectUri).origin;
        const callbackSource = callbackOrigin === 'null' ? new URL(details.redirectUri).protocol : callbackOrigin;
        consent.headers.set('Content-Security-Policy',`default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callbackSource}; frame-ancestors 'none'; base-uri 'none'`);
        return new Response(page(details,consent.handle),{headers:consent.headers});
      }
      if (request.method !== 'POST') return fail('Method not allowed',405,'method_not_allowed');
      if (request.headers.get('Origin') !== env.OAUTH_ORIGIN) return fail('Invalid form origin',403,'invalid_form_origin');
      if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) return fail('Invalid form',415,'invalid_content_type');
      if (Number(request.headers.get('Content-Length') || 0) > 8192) return fail('Form too large',413,'form_too_large');
      const body = await request.text();
      if (body.length > 8192) return fail('Form too large',413,'form_too_large');
      const form = new URLSearchParams(body);
      const handle = form.get('handle') || '';
      if (form.get('decision') === 'deny') {
        stage = 'deny_consent';
        const denied = await oauth.denyConsent(request,handle);
        return new Response(null,{status:302,headers:denied.headers});
      }
      if (form.get('decision') !== 'approve') return fail('Invalid decision',400,'invalid_decision');
      stage = 'verify_owner_credentials';
      const limited = await env.LOGIN_RATE_LIMIT.limit({key:`login:${request.headers.get('CF-Connecting-IP') || 'local'}`});
      if (!limited.success) {
        logFailure(429,'login_rate_limited');
        return new Response('Too many sign-in attempts. Try again in a minute.',{status:429,headers:{'Retry-After':'60','Cache-Control':'no-store'}});
      }
      const expected = await fingerprint(env.HUCKLEBERRY_EMAIL, env.HUCKLEBERRY_PASSWORD);
      const supplied = await fingerprint(form.get('email') || '', form.get('password') || '');
      if (!env.HUCKLEBERRY_EMAIL || !env.HUCKLEBERRY_PASSWORD || !equal(expected,supplied)) return fail('Sign-in failed. Go back and check your credentials.',401,'owner_credentials_rejected');
      stage = 'approve_consent';
      const approved = await oauth.approveConsent(request,handle,{scope:[SCOPE,'offline_access']});
      stage = 'complete_authorization';
      const {redirectTo} = await oauth.completeAuthorization({request:approved.request,userId:'owner',metadata:{label:'Huckleberry owner'},scope:[SCOPE,'offline_access'],props:{ownerFingerprint:expected}});
      approved.headers.set('Location',redirectTo);
      approved.headers.set('Referrer-Policy','no-referrer');
      return new Response(null,{status:302,headers:approved.headers});
    } catch (error) {
      if (error instanceof AuthorizationError) logFailure(request.method === 'GET' && error.redirectTo ? 302 : 400,error.code,error.description);
      else if (error instanceof CimdFetchError) logFailure(400,error.reason);
      else logFailure(500,'unexpected_error');
      // Never use redirect context from form input or a failed consent submission.
      if (request.method === 'GET' && error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo,302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) return localError('This authorization request is invalid or expired. Start the connection again.');
      throw error;
    }
  },
};
