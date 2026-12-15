import { execFile } from 'node:child_process'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { inspectGatewayMiddleware } from './middleware.js'
import { executeReadOnlyGo, resolveGoBuildContext } from './module.js'
import { createGoBuildId, prepareGoStagingDirectory } from '../package/staging.js'
import { removeGeneratedDirectories } from '../package/map.js'
import type { GatewayBridge, GatewayBridgeOperation } from './bridge.js'
import type { GoRouteRegistration } from '../route/registration.js'

const execute=promisify(execFile)
const templates=fileURLToPath(new URL('../../templates/gateway/',import.meta.url))
export interface BridgeCatalogEntry {operation:string;mode:number}
export function operationRegistrySource(template:string,operations:readonly GatewayBridgeOperation[]){
 const packages=[...new Set(operations.map(entry=>entry.package))].sort()
 const aliases=new Map(packages.map((path,index)=>[path,'operationpkg_'+index]))
 const imports=packages.map(path=>aliases.get(path)+' '+JSON.stringify(path)).join('\n')
 const registry=[...operations].sort((a,b)=>a.operation.localeCompare(b.operation)).map(entry=>
  JSON.stringify(entry.operation)+': {Mode: '+(entry.mode==='bytes'?'1':'0')+', Handler: '+aliases.get(entry.package)+'.'+entry.function+'},').join('\n')
 return template.replace('// @@IMPORTS@@',()=>imports).replace('// @@OPERATIONS@@',()=>registry)
}
export async function bridgeRegistrationSource(entries:readonly GoRouteRegistration[],catalog:readonly BridgeCatalogEntry[]|null){
 const packages=[...new Set(entries.map(entry=>entry.package))]
 const imports=packages.map((path,i)=>'bridgepkg_'+i+' '+JSON.stringify(path)).join('\n')
 const calls=entries.map(entry=>{const fn='bridgepkg_'+packages.indexOf(entry.package)+'.'+entry.function;return '{ if err:=validateBridgeRegistrar('+fn+');err!=nil{return nil,err};if err:='+fn+'(r);err!=nil{return nil,err} }'}).join('\n')
 const template=await readFile(join(templates,'ipc_registration.go'),'utf8')
 const source=template.replace('// @@IMPORTS@@',()=>imports).replace('// @@REGISTRATIONS@@',()=>calls).replace('// @@EXPECTED@@',()=>catalog?.map(entry=>JSON.stringify(entry.operation)+': '+entry.mode+',').join('\n')??'')
 return catalog===null?source.replace(/var expectedBridgeCatalog = map\[string\]byte\{[\s\S]*?\}/,'var expectedBridgeCatalog map[string]byte'):source
}
export async function discoverGatewayBridge(root:string,host:string,bridge:GatewayBridge,goFlags?:string):Promise<BridgeCatalogEntry[]>{
 const entries=bridge.register??[],operations=bridge.operations??[]
 if(!entries.length)return operations.map(entry=>({operation:entry.operation,mode:entry.mode==='bytes'?1:0})).sort((a,b)=>a.operation.localeCompare(b.operation))
 const context=await resolveGoBuildContext(host,goFlags),inputs=[...operations,...entries]
 const before=await inspectGatewayMiddleware(root,host,inputs,goFlags,context)
 const staging=await prepareGoStagingDirectory(before.root,createGoBuildId())
 try{
  const directory=join(staging,'bridge');await mkdir(directory)
  await writeFile(join(directory,'registration.go'),await bridgeRegistrationSource(entries,null))
  const definitions=operationRegistrySource((await readFile(join(templates,'ipc_registry.go'),'utf8')).split('\nfunc init()')[0]!,operations)
  await writeFile(join(directory,'operations.go'),definitions)
  await writeFile(join(directory,'main.go'),[
   'package main',
   'import("context";"io";"fmt";"encoding/json";"os";"regexp")',
   'type ipcOperation struct{Mode byte;Handler func(context.Context,[]byte)([]byte,error);StreamHandler func(context.Context,io.Reader,io.Writer,func()error)error}',
   'var ipcOperationPattern=regexp.MustCompile("^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$")',
   'func ipcCallNode(context.Context,string,byte,[]byte)([]byte,error){return nil,fmt.Errorf("Bridge discovery has no peer")}',
   'func ipcCallNodeStream(context.Context,string,io.Reader,io.Writer,func()error)error{return fmt.Errorf("Bridge discovery has no peer")}',
   'func main(){ops,err:=collectBridgeOperations();if err!=nil{panic(err)};catalog:=map[string]byte{};for name,op:=range ops{catalog[name]=op.Mode};b,err:=json.Marshal(catalog);if err!=nil{panic(err)};if err=os.WriteFile(os.Args[1],b,0600);err!=nil{panic(err)}}',
  ].join('\n'))
  const binary=join(staging,process.platform==='win32'?'discover.exe':'discover'),path=join(staging,'catalog.json')
  await executeReadOnlyGo(['build','-mod='+context.mode,'-trimpath','-buildvcs=false','-o',binary,'./'+relative(host,directory).split(sep).join('/')],host,context,{timeout:120000,maxBuffer:4*1024*1024})
  try{await execute(binary,[path],{cwd:host,windowsHide:true,timeout:10000,maxBuffer:1024*1024})}catch(error){throw new Error('Bridge registration discovery failed: '+String((error as {stderr?:string}).stderr??error))}
  const raw:unknown=JSON.parse(await readFile(path,'utf8'))
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length>4096)throw new Error('Invalid Bridge catalog')
  const catalog=Object.entries(raw).map(([operation,mode])=>{if(!/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/.test(operation)||operation.length>128||![0,1,2].includes(mode))throw new Error('Invalid Bridge catalog');return {operation,mode:mode as number}}).sort((a,b)=>a.operation.localeCompare(b.operation))
  if((await inspectGatewayMiddleware(root,host,inputs,goFlags,context)).digest!==before.digest)throw new Error('Bridge inputs changed during discovery')
  return catalog
 }finally{await removeGeneratedDirectories(await realpath(root),[staging])}
}
