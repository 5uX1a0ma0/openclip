import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import ts from 'typescript';

const origin=process.env.OPENCLIP_TEST_ORIGIN || 'http://127.0.0.1:5177';
const debug=process.env.OPENCLIP_CHROME_DEBUG || 'http://127.0.0.1:9227';
const list=await (await fetch(`${debug}/json/list`, {signal:AbortSignal.timeout(10000)})).json();
const socket=new WebSocket(list.find(x=>x.type==='page').webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('browser socket connection timed out')),10000);socket.onopen=()=>{clearTimeout(timer);resolve();};socket.onerror=error=>{clearTimeout(timer);reject(error);};});
let sequence=0;const pending=new Map();
socket.onmessage=e=>{const response=JSON.parse(e.data);if(response.id){const callbacks=pending.get(response.id);if(!callbacks)return;pending.delete(response.id);if(response.error)callbacks.reject(new Error(JSON.stringify(response.error)));else callbacks.resolve(response.result);}};
const command=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timed out: ${method}`));},method==='Runtime.evaluate'?180000:15000);pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});socket.send(JSON.stringify({id,method,params}));});
const evaluate=async(expression)=>{const value=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(value.exceptionDetails)throw new Error(JSON.stringify(value.exceptionDetails));return value.result.value;};
if(process.argv.includes('--status')) {
 console.log(await command('Browser.getVersion'));
 console.log(await evaluate('({ready:window.ready,copy:window.copyState,stage:window.perfStage,location:location.href})'));
 socket.close(); process.exit(0);
}
try{
 await command('Page.enable');await command('Page.navigate',{url:`${origin}/tests/browser.html`});
 for(let i=0;i<200;i++){if(await evaluate('window.ready'))break;await new Promise(r=>setTimeout(r,100));if(i===199)throw new Error('page not ready');}
 const images=await evaluate('window.runImages()'); console.log('image formats passed');
 await command('Browser.grantPermissions',{origin,permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
 await command('Input.dispatchMouseEvent',{type:'mousePressed',x:30,y:30,button:'left',clickCount:1});
 await command('Input.dispatchMouseEvent',{type:'mouseReleased',x:30,y:30,button:'left',clickCount:1});
 let clipboard;
 for(let i=0;i<100;i++){clipboard=await evaluate('window.copyState');if(typeof clipboard==='object')break;await new Promise(r=>setTimeout(r,50));}
 if(clipboard.error || clipboard.mime!=='image/png' || clipboard.width!==4 || clipboard.height!==3)throw new Error(`clipboard: ${JSON.stringify(clipboard)}`);
 console.log('standard PNG clipboard passed');
 const source=execFileSync('git',['show',`${process.env.OPENCLIP_BASELINE_REF || 'HEAD'}:frontend/src/crypto.ts`],{encoding:'utf8'});
 const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 await evaluate(`(async () => { window.baseline = await import(${JSON.stringify('data:text/javascript;base64,'+Buffer.from(compiled).toString('base64'))}); })()`);
 const performance=await evaluate('window.runPerformance(window.baseline)');
 const result={date:new Date().toISOString(),browser:await command('Browser.getVersion'),images,clipboard,performance};
 writeFileSync(process.env.OPENCLIP_BROWSER_REPORT || '/tmp/openclip-browser-results.json',JSON.stringify(result,null,2));
 console.log(JSON.stringify(result,null,2));
}finally{socket.close();}
