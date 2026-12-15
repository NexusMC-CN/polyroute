import { expect, it } from 'vitest'
import { BridgeRegistry } from '../../../src/bridge/ipc/registry.js'

it('freezes receiver-local operation names and reports exact required capabilities',()=>{
 const registry=new BridgeRegistry()
 registry.registerJson('catalog.lookup',async value=>value)
 registry.registerBytes('image.decode',async value=>value)
 registry.registerStream('archive.read',async()=>{})
 expect(()=>registry.registerBytes('catalog.lookup',async value=>value)).toThrow(/duplicate/i)
 expect(registry.freeze()).toEqual([{operation:'archive.read',mode:2},{operation:'catalog.lookup',mode:0},{operation:'image.decode',mode:1}])
 expect(registry.requiredCapabilities()).toEqual(['reverse-json','reverse-bytes','stream-bytes'])
 expect(()=>registry.registerJson('late',async value=>value)).toThrow(/frozen/i)
 expect(()=>new BridgeRegistry().registerJson('Bad Name',async value=>value)).toThrow(/operation/i)
})
