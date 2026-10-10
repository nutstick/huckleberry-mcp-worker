import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { randomBytes, createHash } from 'node:crypto';
const env = parseEnv(readFileSync(new URL('../.dev.vars',import.meta.url),'utf8'));
const base = (process.argv[2] || 'http://localhost:8787').replace(/\/$/,'');
const resource = base+'/mcp';
const redirect = 'https://chatgpt.com/connector_platform/oauth/callback';
const cookies = new Map();
async function request(path, options={}) {
  const res = await fetch(path.startsWith('http')?path:base+path,{...options,redirect:'manual'});
  for (const line of res.headers.getSetCookie()) { const pair=line.split(';')[0]; const i=pair.indexOf('=');cookies.set(pair.slice(0,i),pair.slice(i+1)); }
  return res;
}
const cookie = () => [...cookies].map(([k,v])=>k+'='+v).join('; ');
async function form(path, values, headers={}) {
  return request(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(values)});
}
async function rpc(token, method='tools/list',params={}) {
  const res = await request('/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  const raw=await res.text();
  const data=res.headers.get('Content-Type')?.includes('text/event-stream')?JSON.parse(raw.split('\n').find(x=>x.startsWith('data: ')).slice(6)):JSON.parse(raw);
  return {status:res.status,data};
}
async function main() {
  const unauthorized=await request('/mcp'); assert.equal(unauthorized.status,401);
  assert.match(unauthorized.headers.get('WWW-Authenticate'),/resource_metadata=/);
  const metadata=await (await request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource,resource);
  const discovery=await (await request('/.well-known/oauth-authorization-server')).json();
  assert.ok(discovery.code_challenge_methods_supported.includes('S256'));
  assert.equal(discovery.client_id_metadata_document_supported,true);
  assert.equal((await request('/mcp/'+env.MCP_URL_TOKEN)).status,404);
  assert.equal((await request('/mcp',{headers:{Authorization:'Bearer '+env.MCP_AUTH_TOKEN}})).status,401);
  const registered=await request('/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'Huckleberry deployment check <script>alert(1)</script>',redirect_uris:[redirect],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});
  assert.equal(registered.status,201);
  const client=await registered.json();
  const verifier=randomBytes(32).toString('base64url');
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const auth=new URL(discovery.authorization_endpoint);
  for (const [key,value] of Object.entries({client_id:client.client_id,redirect_uri:redirect,response_type:'code',scope:'huckleberry offline_access',state:'deployment-check',code_challenge:challenge,code_challenge_method:'S256',resource})) auth.searchParams.set(key,value);
  const badRedirect=new URL(auth);badRedirect.searchParams.set('redirect_uri','https://attacker.invalid/callback');
  const rejected=await request(badRedirect.href); assert.equal(rejected.status,400);assert.equal(rejected.headers.get('Location'),null);
  const page=await request(auth.href);assert.equal(page.status,200);
  assert.equal(page.headers.get('X-Frame-Options'),'DENY');
  assert.equal(page.headers.get('Referrer-Policy'),'same-origin');
  assert.match(page.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  assert.ok(page.headers.get('Content-Security-Policy').includes("form-action 'self' https://chatgpt.com;"));
  const html=await page.text();
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&#60;script&#62;'));
  const handle=html.match(/name="handle" value="([^"]+)"/)[1];
  const values={handle,decision:'approve',email:env.HUCKLEBERRY_EMAIL,password:env.HUCKLEBERRY_PASSWORD};
  assert.equal((await form('/authorize',values,{Origin:'https://attacker.invalid',Cookie:cookie()})).status,403);
  assert.equal((await form('/authorize',values,{Origin:base})).status,400);
  assert.equal((await form('/authorize',{...values,password:'incorrect'},{Origin:base,Cookie:cookie()})).status,401);
  const allowed=await form('/authorize',values,{Origin:base,Cookie:cookie()});assert.equal(allowed.status,302);
  assert.equal((await form('/authorize',values,{Origin:base,Cookie:cookie()})).status,400);
  const callback=new URL(allowed.headers.get('Location'));assert.equal(callback.origin,new URL(redirect).origin);assert.equal(callback.searchParams.get('state'),'deployment-check');
  const code=callback.searchParams.get('code');assert.ok(code);
  const exchange={grant_type:'authorization_code',client_id:client.client_id,code,redirect_uri:redirect,code_verifier:verifier,resource};
  assert.equal((await form(discovery.token_endpoint,{...exchange,code_verifier:'wrong'})).status,400);
  assert.equal((await form(discovery.token_endpoint,{...exchange,resource:'https://attacker.invalid/mcp'})).status,400);
  const tokenResponse=await form(discovery.token_endpoint,exchange);assert.equal(tokenResponse.status,200);
  const tokens=await tokenResponse.json();assert.equal(tokens.expires_in,3600);assert.ok(tokens.refresh_token);
  const listed=await rpc(tokens.access_token);assert.equal(listed.status,200);assert.equal(listed.data.result.tools.length,24);
  assert.ok(listed.data.result.tools.every(t=>t._meta.securitySchemes[0].type==='oauth2'));
  const profiles=await rpc(tokens.access_token,'tools/call',{name:'list_children',arguments:{}});
  assert.ok(profiles.data.result && !profiles.data.result.isError,'Huckleberry read failed');
  const children=JSON.parse(profiles.data.result.content.find(x=>x.type==='text').text);assert.ok(Array.isArray(children));
  const refresh=await form(discovery.token_endpoint,{grant_type:'refresh_token',client_id:client.client_id,refresh_token:tokens.refresh_token,resource});assert.equal(refresh.status,200);
  const fresh=await refresh.json();assert.equal((await rpc(fresh.access_token)).status,200);
  const revoked=await form(discovery.revocation_endpoint,{client_id:client.client_id,token:fresh.refresh_token,token_type_hint:'refresh_token'});assert.equal(revoked.status,200);
  assert.equal((await request('/mcp',{headers:{Authorization:'Bearer '+fresh.access_token}})).status,401);
  assert.equal((await form(discovery.token_endpoint,exchange)).status,400);
  assert.equal((await form(discovery.token_endpoint,{grant_type:'refresh_token',client_id:client.client_id,refresh_token:fresh.refresh_token,resource})).status,400);
  console.log(`PASS: OAuth discovery and CIMD, old-token rejection, exact redirects, CSRF/browser binding, owner-only login, PKCE, single-use codes, 24 tools, Huckleberry read (${children.length} profile(s)), refresh and revocation.`);
}
main().catch(error=>{let message=error.stack;for(const value of Object.values(env)) if(value) message=message.replaceAll(value,'[redacted]');console.error(message);process.exitCode=1;});
