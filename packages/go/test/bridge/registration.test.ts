import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { buildGateway, identifyGateway } from '../../src/index.js'
import { bridgeFixture, startBuiltGateway } from '../support/bridge.js'
import { finished } from 'node:stream/promises'
import { createRequire } from 'node:module'
import { installRuntimeBridge } from '../../../node/src/bridge/runtime.js'
import { buildReScript } from '../../../rescript/src/index.js'
import { openNegotiatedIpcConnection } from '../../../node/src/bridge/ipc/connection.js'
const Fastify=createRequire(new URL('../../../node/package.json',import.meta.url))('fastify')
const require=createRequire(import.meta.url)

const register=[{package:'example.com/bridge/service/internal/callbacks',function:'RegisterBridge'}]
const registrar=`interface {
 HandleJSON(string,func(context.Context,[]byte)([]byte,error)) error
 HandleBytes(string,func(context.Context,[]byte)([]byte,error)) error
 HandleStream(string,func(context.Context,io.Reader,io.Writer,func()error)error) error
 CallNodeJSON(context.Context,string,[]byte)([]byte,error)
 CallNodeBytes(context.Context,string,[]byte)([]byte,error)
 CallNodeStream(context.Context,string,io.Reader,io.Writer,func()error)error
}`
async function fixture(body:string){
 const root=await bridgeFixture()
 await mkdir(join(root,'service/internal/callbacks'))
 await writeFile(join(root,'service/internal/callbacks/register.go'),`package callbacks
import("context";"io")
type Registrar = ${registrar}
func RegisterBridge(r Registrar)error{${body}}
`)
 return root
}
it('builds register-only Go handlers and a reverse facade without changing module files',async()=>{
 const root=await fixture(`if err:=r.HandleJSON("callback",func(ctx context.Context,b []byte)([]byte,error){return r.CallNodeJSON(ctx,"node.echo",b)});err!=nil{return err};return r.HandleStream("echo.stream",func(_ context.Context,in io.Reader,out io.Writer,_ func()error)error{_,err:=io.Copy(out,in);return err})`)
 const before=await readFile(join(root,'go.mod'),'utf8')
 const built=await buildGateway({projectRoot:root,routes:[],outputPath:join(root,'gateway.exe'),gateway:{bridge:{register}}})
 const host=await startBuiltGateway(root,built,'bridge-token'),app=Fastify()
 const partial=await openNegotiatedIpcConnection({...host.startup.bridge,token:'bridge-token',gatewayArtifactId:built.gatewayArtifactId},()=>{},()=>{},{nodeInstanceId:'c'.repeat(32),capabilities:['unary-json','unary-bytes']}).then(async channel=>{await channel.close();return true},()=>false)
 expect(partial).toBe(false)
 await installRuntimeBridge(app,{...host.startup.bridge,token:'bridge-token',gatewayArtifactId:built.gatewayArtifactId},'a'.repeat(32))
 const client=app.polyrouteGo!
 try{
  client.registerJson('node.echo',async input=>({node:input}))
  await app.ready()
  expect(()=>client.registerJson('late',async input=>input)).toThrow(/frozen/i)
  expect(await client.callJson('callback',{value:7})).toEqual({node:{value:7}})
  const stream=client.stream('echo.stream'),parts:Buffer[]=[];stream.end(Buffer.alloc(1048593,8))
  for await(const data of stream)parts.push(data);await finished(stream,{cleanup:true})
  expect(Buffer.concat(parts)).toEqual(Buffer.alloc(1048593,8))
  expect(await readFile(join(root,'go.mod'),'utf8')).toBe(before)
 }finally{await app.close()}
},120000)
it.each([
 ['duplicate',`r.HandleJSON("same",func(context.Context,[]byte)([]byte,error){return nil,nil});return r.HandleBytes("same",func(context.Context,[]byte)([]byte,error){return nil,nil})`],
 ['outbound registration',`_,_=r.CallNodeJSON(context.Background(),"init",nil);return nil`],
 ['invalid handler',`return r.HandleJSON("nil",nil)`],
])('rejects %s during discovery before publishing a Gateway',async(_name,body)=>{
 const root=await fixture(body),before=await readFile(join(root,'go.mod'),'utf8')
 await expect(identifyGateway(root,[],{gateway:{bridge:{register}}})).rejects.toThrow(/Bridge|bridge|registration|duplicate|nil/i)
 expect(await readFile(join(root,'go.mod'),'utf8')).toBe(before)
},120000)

it('runs compiled ReScript unary callbacks and streams through the real Go Gateway',async()=>{
 const root=await fixture('if err:=r.HandleJSON("callback",func(ctx context.Context,b []byte)([]byte,error){return r.CallNodeJSON(ctx,"node.echo",b)});err!=nil{return err};if err:=r.HandleBytes("callback.bytes",func(ctx context.Context,b []byte)([]byte,error){return r.CallNodeBytes(ctx,"node.bytes",b)});err!=nil{return err};if err:=r.HandleStream("echo.stream",func(_ context.Context,in io.Reader,out io.Writer,_ func()error)error{_,err:=io.Copy(out,in);return err});err!=nil{return err};return r.HandleStream("callback.stream",func(ctx context.Context,in io.Reader,out io.Writer,closeWrite func()error)error{return r.CallNodeStream(ctx,"node.stream",in,out,closeWrite)})')
 await mkdir(join(root,'src'));await mkdir(join(root,'node_modules/@rescript'),{recursive:true})
 const compiler=require.resolve('rescript/package.json'),compilerRequire=createRequire(compiler)
 await symlink(dirname(compiler),join(root,'node_modules/rescript'),'junction')
 await symlink(dirname(compilerRequire.resolve('@rescript/runtime/package.json')),join(root,'node_modules/@rescript/runtime'),'junction')
 for(const name of ['PolyRoute.res','PolyRouteGo.res'])await cp(fileURLToPath(new URL('../../../rescript/bindings/'+name,import.meta.url)),join(root,'src',name))
 await writeFile(join(root,'rescript.json'),JSON.stringify({name:'bridge-rescript',sources:[{dir:'src',subdirs:true}],'package-specs':{module:'esmodule','in-source':true},suffix:'.res.mjs'}))
 await writeFile(join(root,'src/Bridge.res'),[
  'let rec copy = async (reader, stream) => {let chunk = await PolyRouteGo.readStream(reader); if !chunk.done {switch chunk.value { | Some(bytes) => await PolyRouteGo.writeStream(stream, bytes) | None => () }; await copy(reader, stream)}}',
  'let register = (client: PolyRouteGo.t) => {',
  ' client->PolyRouteGo.registerJson("node.echo", async (input, _) => input)',
  ' client->PolyRouteGo.registerBytes("node.bytes", async (input, _) => input)',
  ' client->PolyRouteGo.registerStream("node.stream", async (stream, _) => {await copy(PolyRouteGo.reader(stream), stream); await PolyRouteGo.endStream(stream)})',
  '}',
  'let roundtrip = async (client: PolyRouteGo.t, bytes: PolyRouteGo.bytes, operation: string) => {',
  ' let stream = client->PolyRouteGo.stream(operation)',
  ' let reader = stream->PolyRouteGo.reader',
  ' let send = async () => {await PolyRouteGo.writeStream(stream, bytes); await PolyRouteGo.endStream(stream)}',
  ' let sent = send()',
  ' let rec count = async total => {let part = await PolyRouteGo.readStream(reader); if part.done {total} else {let size = switch part.value { | Some(bytes) => bytes->PolyRouteGo.byteLength | None => 0 }; await count(total + size)}}',
  ' let size = await count(0)',
  ' await sent',
  ' await PolyRouteGo.completeStream(stream)',
  ' size',
  '}',
 ].join('\n'))
 const compiled=await buildReScript({projectRoot:root,sourceFiles:['src/Bridge.res']})
 const rescript=await import(pathToFileURL(join(root,compiled.entries.get('src/Bridge.res')!)).href)
 const built=await buildGateway({projectRoot:root,routes:[],outputPath:join(root,'gateway.exe'),gateway:{bridge:{register}}})
 const host=await startBuiltGateway(root,built,'bridge-token'),app=Fastify()
 try{
  await installRuntimeBridge(app,{...host.startup.bridge,token:'bridge-token',gatewayArtifactId:built.gatewayArtifactId},'e'.repeat(32))
  rescript.register(app.polyrouteGo);await app.ready()
  expect(await app.polyrouteGo!.callJson('callback',{rescript:true})).toEqual({rescript:true})
  const protobuf=Uint8Array.of(8,150,1,18,3,102,111,111)
  expect(await app.polyrouteGo!.callBytes('callback.bytes',protobuf)).toEqual(protobuf)
  for(const operation of ['echo.stream','callback.stream'])expect(await rescript.roundtrip(app.polyrouteGo,Buffer.alloc(2*1024*1024+17,7),operation)).toBe(2*1024*1024+17)
 }finally{await app.close()}
},120000)
