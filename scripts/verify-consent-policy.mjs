import assert from 'node:assert/strict';
import { build } from 'esbuild';
const built=await build({entryPoints:['src/auth.ts'],bundle:true,write:false,format:'esm',platform:'node',plugins:[{
 name:'mock-worker-runtime',setup(builder){
  builder.onResolve({filter:/^cloudflare:workers$/},()=>({path:'runtime',namespace:'mock-worker'}));
  builder.onLoad({filter:/.*/,namespace:'mock-worker'},()=>({contents:'export class WorkerEntrypoint {}'}));
 },
}]});
const {authHandler}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
globalThis.fetch=async()=>{throw new Error('Unexpected network access');};
async function policy(redirectUri) {
 const response=await authHandler.fetch(new Request('https://worker.example/authorize'),{
  OAUTH_PROVIDER:{
   parseAuthRequest:async()=>({scope:['huckleberry']}),
   describeConsent:async()=>({clientName:'Test',redirectUri,redirectHost:new URL(redirectUri).hostname}),
   beginConsent:async()=>({handle:'dummy-handle',headers:new Headers({'Cache-Control':'no-store','X-Frame-Options':'DENY'})}),
  },
 });
 assert.equal(response.status,200);
 assert.equal(response.headers.get('Referrer-Policy'),'same-origin');
 assert.equal(response.headers.get('Cache-Control'),'no-store');
 assert.equal(response.headers.get('X-Frame-Options'),'DENY');
 const csp=response.headers.get('Content-Security-Policy');
 assert.ok(csp.includes("frame-ancestors 'none'"));
 return csp;
}
for(const uri of ['https://oauth-redirect.googleusercontent.com/r/test','https://chatgpt.com/connector_platform_oauth_redirect','https://new-client.example/callback','http://127.0.0.1:9876/callback','muse://oauth/callback']){
 const csp=await policy(uri);
 assert.ok(!csp.includes('form-action'));
 assert.ok(csp.includes("default-src 'none'"));
 assert.ok(csp.includes("base-uri 'none'"));
}
console.log('PASS: consent policy supports callback redirect chains without client-specific allowlists; framing, resource and base-URI restrictions remain. All OAuth helpers mocked.');
