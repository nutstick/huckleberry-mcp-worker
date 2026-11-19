import assert from 'node:assert/strict';
import { build } from 'esbuild';
const built = await build({stdin:{contents:`export {Huckleberry} from './src/huckleberry'; export {registerRecordTools} from './src/tools/records'; export {DELETE_FIELD} from './src/firestore';`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'node'});
const {Huckleberry,registerRecordTools,DELETE_FIELD} = await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
// No credentials are loaded, and unexpected network access fails the test.
globalThis.fetch = async () => { throw new Error('Unexpected network call'); };
const hb = new Huckleberry('dummy@example.invalid','dummy-password','UTC');
let checks=0;
hb.getChildren = async () => { checks++; return [{uid:'child-test',name:'Dummy',birth_date:null}]; };
const mutations=[];
hb.db.deleteDoc = async path => mutations.push({method:'DELETE',path});
hb.db.updateDoc = async (path,updates) => mutations.push({method:'PATCH',path,updates});
hb.db.runQuery = async () => [];
let schema,handler;
registerRecordTools({registerTool(_name,config,fn){schema=config.inputSchema;handler=fn;}},hb);
const attacks=['../../../childs/child-test','../x','..','.','%2e%2e%2fchilds%2fchild-test','%252e%252e%252fchilds','record?updateMask.fieldPaths=timer','record/child','record\\child','', 'record#', '#entry', 'record#entry#extra', 'record#../entry', 'record#entry/other','record\n'];
for(const id of attacks){
 assert.equal(schema.safeParse({child_uid:'child-test',type:'sleep',interval_id:id}).success,false,`Schema accepted ${JSON.stringify(id)}`);
 await assert.rejects(hb.deleteRecord('sleep','child-test',id));
}
for(const child of ['../childs/child-test','%2e%2e','..','child?x=1']) await assert.rejects(hb.deleteRecord('sleep',child,'record-test'));
await assert.rejects(hb.deleteRecord('constructor','child-test','record-test'));
assert.equal(mutations.length,0);assert.equal(checks,0,'Invalid inputs must fail before source access');
await assert.rejects(hb.deleteRecord('sleep','not-owned','record-test'),/Invalid child_uid/);
assert.equal(mutations.length,0);
const collections={sleep:['sleep','intervals'],feed:['feed','intervals'],pump:['pump','intervals'],diaper:['diaper','intervals'],growth:['health','data']};
for(const [type,[collection,sub]] of Object.entries(collections)){
 await handler(schema.parse({child_uid:'child-test',type,interval_id:'1786799661021-e949'}));
 const last=mutations.at(-1);assert.equal(last.method,'DELETE');assert.equal(last.path,`${collection}/child-test/${sub}/1786799661021-e949`);
 const url=new URL('https://firestore.googleapis.com/v1/projects/test/databases/(default)/documents/'+last.path);
 assert.equal(url.search,'');assert.equal(url.hash,'');assert.ok(url.pathname.endsWith('/documents/'+last.path));
 await handler(schema.parse({child_uid:'child-test',type,interval_id:'batch-document#1786799661021-e949'}));
 const batch=mutations.at(-1);assert.equal(batch.method,'PATCH');assert.equal(batch.path,`${collection}/child-test/${sub}/batch-document`);
 assert.equal(batch.updates['data.`1786799661021-e949`'],DELETE_FIELD);
}
await hb.deleteRecord('sleep','child-test','record:opaque');
assert.equal(mutations.at(-1).path,'sleep/child-test/intervals/record%3Aopaque');
console.log('PASS: traversal, encoded traversal, query/fragment injection, invalid batch IDs and unowned children rejected; regular and batch deletions remain confined to each tracker. All storage mocked.');
