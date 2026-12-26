import { ApiPromise, WsProvider } from '@polkadot/api'
const api = await ApiPromise.create({ provider: new WsProvider('ws://127.0.0.1:9944'), noInitWarn: true })
const d: any = api.query.drand
for (let i = 0; i < 4; i++) { console.log(new Date().toISOString().slice(11,19), 'lastStoredRound', (await d.lastStoredRound()).toString(), 'oldest', (await d.oldestStoredRound()).toString()); await new Promise(r => setTimeout(r, 10000)) }
await api.disconnect()
