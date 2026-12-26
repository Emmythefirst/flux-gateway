import { ApiPromise, WsProvider } from '@polkadot/api'
const api = await ApiPromise.create({ provider: new WsProvider('ws://127.0.0.1:9944'), noInitWarn: true })
const [chain, ver, hdr] = await Promise.all([api.rpc.system.chain(), api.rpc.state.getRuntimeVersion(), api.rpc.chain.getHeader()])
console.log('chain', chain.toString(), 'spec', ver.specName.toString(), ver.specVersion.toNumber(), 'block', hdr.number.toNumber())
const st = api.tx.subtensorModule
const want = /weight|register|network|serve|start_call|faucet|commit|reveal|stake|service|gamma/i
console.log('subtensorModule calls:', Object.keys(st).filter(k => want.test(k)).join(' '))
console.log('pallets:', Object.keys(api.tx).join(' '))
console.log('TotalNetworks', (await api.query.subtensorModule.totalNetworks()).toString())
console.log('Alice free', (await api.query.system.account('5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY')).data.free.toString())
for (const n of [0,1]) console.log('netuid', n, 'CR', (await api.query.subtensorModule.commitRevealWeightsEnabled(n)).toString(), 'tempo', (await api.query.subtensorModule.tempo(n)).toString(), 'WRL', (await api.query.subtensorModule.weightsSetRateLimit(n)).toString())
console.log('NetworkMinLockCost', (await api.query.subtensorModule.networkMinLockCost?.())?.toString(), 'NetworkLastLockCost', (await api.query.subtensorModule.networkLastLockCost?.())?.toString())
await api.disconnect()
