import { ApiPromise, WsProvider } from '@polkadot/api'
const api = await ApiPromise.create({ provider: new WsProvider('ws://127.0.0.1:9944'), noInitWarn: true })
const q: any = api.query.subtensorModule
const keys = Object.keys(q).filter(k => /gamma|taoUsd|oracle|service/i.test(k))
console.log('gamma/service storage:', keys.join(' '))
for (const k of keys) { try { if (q[k].meta.type.isPlain) console.log(' ', k, '=', JSON.stringify(q[k] ? (await q[k]()).toJSON() : null).slice(0, 120)) } catch {} }
for (const k of ['subnetGammaEnabled','gammaEnabled']) if (q[k] && !q[k].meta.type.isPlain) console.log(' ', k, '(2) =', JSON.stringify((await q[k](2)).toJSON()))
console.log('oracle-ish calls:', Object.keys(api.tx.adminUtils).filter(k=>/oracle|taoUsd/i.test(k)).map(k=>k+'('+(api.tx.adminUtils as any)[k].meta.args.map((a:any)=>a.name+':'+a.type).join(',')+')').join(' '))
console.log('other pallets w/ price feed:', Object.keys(api.tx).filter(p => Object.keys((api.tx as any)[p]).some(c => /price|oracle/i.test(c))).join(' '))
await api.disconnect()
