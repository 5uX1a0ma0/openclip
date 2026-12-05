import { afterEach, describe, expect, it, vi } from 'vitest';

class FakeWorker {
  static instances: FakeWorker[]=[];
  messages: Array<{id:number;action?:string;taskId?:string}>=[];
  listeners=new Map<string,(event:{data:unknown})=>void>();
  constructor(){FakeWorker.instances.push(this);}
  addEventListener(type:string,listener:(event:{data:unknown})=>void){this.listeners.set(type,listener);}
  postMessage(message:{id:number;action?:string;taskId?:string}){this.messages.push(message);}
  terminate(){}
  reply(data:unknown){this.listeners.get('message')?.({data});}
}
afterEach(()=>{vi.unstubAllGlobals();FakeWorker.instances=[];});
describe('worker task cancellation',()=>{
 it('discards late crypto results and keeps the next task independent',async()=>{
  vi.resetModules();vi.stubGlobal('Worker',FakeWorker);
  const {encryptChunkBytesFast,closeCryptoWorker}=await import('./crypto_worker_client');
  const controller=new AbortController();
  const pending=encryptChunkBytesFast({} as CryptoKey,new Uint8Array([1]),new Uint8Array(),{signal:controller.signal,taskId:'old'});
  const checked=expect(pending).rejects.toMatchObject({name:'AbortError'});
  const worker=FakeWorker.instances[0];const first=worker.messages[0];controller.abort();await checked;
  expect(worker.messages[1]).toMatchObject({action:'cancel',id:first.id,taskId:'old'});
  worker.reply({id:first.id,ok:true,data:new Uint8Array([9]).buffer});
  const next=encryptChunkBytesFast({} as CryptoKey,new Uint8Array([2]),new Uint8Array(),{taskId:'new'});
  const request=worker.messages.at(-1)!;worker.reply({id:request.id,ok:true,data:new Uint8Array([3]).buffer});
  await expect(next).resolves.toEqual(new Uint8Array([3]));closeCryptoWorker();
 });
 it('cancels a hash task without invoking the compatibility fallback',async()=>{
  vi.resetModules();vi.stubGlobal('Worker',FakeWorker);
  const {sha256BlobFast,closeSha256Worker}=await import('./sha256_worker_client');
  const controller=new AbortController();const pending=sha256BlobFast(new Blob(['hash']),controller.signal,'hash-task');
  const checked=expect(pending).rejects.toMatchObject({name:'AbortError'});const worker=FakeWorker.instances[0];
  controller.abort();await checked;
  expect(worker.messages[1]).toMatchObject({action:'cancel',taskId:'hash-task'});
  worker.reply({id:worker.messages[0].id,ok:true,digest:new Uint8Array(32).buffer});closeSha256Worker();
 });
});
