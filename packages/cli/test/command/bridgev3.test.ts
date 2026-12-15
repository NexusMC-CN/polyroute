import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'

it('pins file-route callbacks across Node rollout, Gateway recovery and rollback',async()=>{
 const root=await mkdtemp(join(tmpdir(),'polyroute-v3-cli-')),diagnostics:string[]=[]
 let runtime:StartedRuntime|undefined,oldRequest:Promise<unknown>|undefined
 let stage='startup'
 try{
  for(const path of ['src/routes/callback','internal/bridgeclient','internal/operations'])await mkdir(join(root,path),{recursive:true})
  await writeFile(join(root,'package.json'),'{"type":"module","name":"bridge-v3-app"}')
  await writeFile(join(root,'go.mod'),'module example.com/v3\n\ngo 1.26.0\nrequire (\n github.com/Microsoft/go-winio v0.6.4\n golang.org/x/sys v0.49.0\n)\n')
  await cp(fileURLToPath(new URL('../../../../fixtures/bridge-ipc/go.sum',import.meta.url)),join(root,'go.sum'))
  await writeFile(join(root,'internal/bridgeclient/client.go'),[
   'package bridgeclient', 'import("context";"io")',
   'type Client interface{CallNodeJSON(context.Context,string,[]byte)([]byte,error);CallNodeBytes(context.Context,string,[]byte)([]byte,error);CallNodeStream(context.Context,string,io.Reader,io.Writer,func()error)error}',
   'var client Client', 'func Install(c Client){if client!=nil{panic("already installed")};client=c}',
   'func Call(ctx context.Context)([]byte,error){return client.CallNodeJSON(ctx,"node.echo",[]byte("null"))}',
  ].join('\n'))
  const goSource=(version:string)=>[
   'package operations', 'import("context";"io";"example.com/v3/internal/bridgeclient")',
   'func RegisterBridge(r interface{HandleJSON(string,func(context.Context,[]byte)([]byte,error))error;HandleBytes(string,func(context.Context,[]byte)([]byte,error))error;HandleStream(string,func(context.Context,io.Reader,io.Writer,func()error)error)error;CallNodeJSON(context.Context,string,[]byte)([]byte,error);CallNodeBytes(context.Context,string,[]byte)([]byte,error);CallNodeStream(context.Context,string,io.Reader,io.Writer,func()error)error})error{',
   'bridgeclient.Install(r);if err:=r.HandleJSON("go.version",func(context.Context,[]byte)([]byte,error){return []byte("\\"'+version+'\\""),nil});err!=nil{return err};return r.HandleStream("echo.stream",func(_ context.Context,in io.Reader,out io.Writer,_ func()error)error{_,err:=io.Copy(out,in);return err})}',
  ].join('\n')
  await writeFile(join(root,'internal/operations/register.go'),goSource('g1'))
  await writeFile(join(root,'src/routes/callback/route.go'),[
   'package callback','import("net/http";"os";"time";"example.com/v3/internal/bridgeclient")',
   'func GET(w http.ResponseWriter,r *http.Request){if r.URL.Query().Get("wait")=="1"{os.WriteFile(".polyroute/oldstarted",nil,0600);for{if _,err:=os.Stat(".polyroute/release");err==nil{break};select{case<-r.Context().Done():return;case<-time.After(10*time.Millisecond):}}};b,err:=bridgeclient.Call(r.Context());if err!=nil{http.Error(w,"callback unavailable",503);return};w.Header().Set("Content-Type","application/json");w.Write(b)}',
  ].join('\n'))
  const plugin=(version:string)=>'export default async function(app){const b=app.polyrouteGo;b.registerJson("node.echo",async()=>({node:"'+version+'"}));app.get("/version",async()=>b.callJson("go.version",null));app.post("/stream",async(req,reply)=>{const s=b.stream("echo.stream");s.end(Buffer.alloc(1048593,7));return reply.send(s)})}'
  await writeFile(join(root,'plugin.mjs'),plugin('n1'))
  await writeFile(join(root,'polyroute.config.json'),JSON.stringify({gateway:{bridge:{register:[{package:'example.com/v3/internal/operations',function:'RegisterBridge'}]}},plugins:[{name:'app',module:'./plugin.mjs',routes:[{id:'version',path:'/version',methods:['GET']},{id:'stream',path:'/stream',methods:['POST']}]}]}))
  const metadata=await Promise.all(['go.mod','go.sum'].map(p=>readFile(join(root,p),'utf8')))
  runtime=await runApplication(root,{port:0},true,()=>{},message=>diagnostics.push(message))
  const first=runtime.status(),request=async(path='/callback')=>{const response=await fetch('http://'+runtime!.status().publicAddress+path,{signal:AbortSignal.timeout(30000)});if(!response.ok)throw new Error(await response.text());return response.headers.get('content-type')?.includes('json')?response.json():response.text()}
  stage='initial callback';expect(await request()).toEqual({node:'n1'})
  const bytes=await fetch('http://'+first.publicAddress+'/stream',{method:'POST'}).then(r=>r.arrayBuffer());expect(new Uint8Array(bytes)).toEqual(new Uint8Array(1048593).fill(7))
  stage='old request';oldRequest=request('/callback?wait=1');void oldRequest.catch(()=>{})
  await vi.waitFor(async()=>expect(await readFile(join(root,'.polyroute/oldstarted'),'utf8')).toBe(''))
  await writeFile(join(root,'plugin.mjs'),plugin('n2'))
  await vi.waitFor(async()=>expect(await request()).toEqual({node:'n2'}),{timeout:30000,interval:50})
  await writeFile(join(root,'.polyroute/release'),'go')
  stage='old pinned callback';expect(await oldRequest).toEqual({node:'n1'})
  await vi.waitFor(()=>{expect(runtime!.status().nodePid).not.toBe(first.nodePid);expect(runtime!.status().generationId).not.toBe(first.generationId)},{timeout:10000})
  const node=runtime.status();expect(node.gatewayPid).toBe(first.gatewayPid);expect(node.gatewayArtifactId).toBe(first.gatewayArtifactId)
  stage='Gateway recovery';process.kill(node.gatewayPid)
  await vi.waitFor(()=>expect(runtime!.status().gatewayPid).not.toBe(node.gatewayPid),{timeout:30000})
  expect(runtime.status().nodePid).toBe(node.nodePid);expect(await request()).toEqual({node:'n2'})
  stage='Go update';await writeFile(join(root,'internal/operations/register.go'),goSource('g2'))
  await vi.waitFor(async()=>expect(await request('/version')).toBe('g2'),{timeout:45000})
  stage='rollback';await rollbackCommand(root,node.generationId)
  expect(await request('/version')).toBe('g1');expect(await request()).toEqual({node:'n2'})
  expect(await Promise.all(['go.mod','go.sum'].map(p=>readFile(join(root,p),'utf8')))).toEqual(metadata)
 }catch(error){throw new Error(stage+': '+(diagnostics.join('\n')||'Bridge v3 CLI failed'),{cause:error})}
 finally{await writeFile(join(root,'.polyroute/release'),'go').catch(()=>{});await runtime?.close();await oldRequest?.catch(()=>{});await rm(root,{recursive:true,force:true,maxRetries:3})}
},240000)
