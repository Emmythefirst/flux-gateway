// Gamma feasibility probe against a LOCAL chain that already has the Flux subnet (run `flux demo` or
// `flux start` first). Proves: enable gamma, feed a TAO/USD price, publish a service, mint gamma into
// a customer deposit, spend it at the service, read GammaSpent. LOCAL ONLY (sudo = //Alice).
import { ApiPromise, WsProvider, Keyring } from '@polkadot/api'

const api = await ApiPromise.create({ provider: new WsProvider('ws://127.0.0.1:9944'), noInitWarn: true })
const kr = new Keyring({ type: 'sr25519', ss58Format: 42 })
const alice = kr.addFromUri('//Alice'), ownerCold = kr.addFromUri('//FluxOwner'), ownerHot = kr.addFromUri('//FluxOwner/hot')
const oracle = kr.addFromUri('//FluxOracle'), cust = kr.addFromUri('//FluxCustomer'), spender = kr.addFromUri('//FluxCustomer/gamma')
const q: any = api.query.subtensorModule, t: any = api.tx.subtensorModule, a: any = api.tx.adminUtils
const sig = (p: string, c: string) => (api.tx as any)[p][c].meta.args.map((x: any) => `${x.name}:${x.type}`).join(', ')
for (const [p, c] of [['subtensorModule', 'feedTaoUsdPrice'], ['subtensorModule', 'mintGamma'], ['subtensorModule', 'spendGamma'], ['subtensorModule', 'setService'], ['adminUtils', 'sudoSetGammaEnabled'], ['adminUtils', 'sudoSetSubnetGammaEnabled'], ['adminUtils', 'sudoSetTaoUsdPriceOracle']]) console.log(`${p}.${c}(${sig(p, c)})`)

function send(tx: any, who: any, label: string): Promise<any[]> {
  return new Promise((res, rej) => tx.signAndSend(who, ({ status, events, dispatchError }: any) => {
    const dec = (e: any) => (e?.isModule ? (({ section, name }) => `${section}.${name}`)(api.registry.findMetaError(e.asModule)) : String(e))
    if (dispatchError) return rej(new Error(`${label}: ${dec(dispatchError)}`))
    if (!status.isInBlock) return
    for (const { event } of events) if (event.section === 'sudo' && event.method === 'Sudid' && event.data[0].isErr) return rej(new Error(`${label}: ${dec(event.data[0].asErr)}`))
    res(events.map((e: any) => e.event))
  }).catch((e: Error) => rej(new Error(`${label}: ${e.message}`))))
}
const ev = (evs: any[], m: string) => evs.filter(e => e.method === m).map(e => JSON.stringify(e.data.toHuman()))

let netuid = -1
for (let n = 1; n < 8; n++) if ((await q.networksAdded(n)).isTrue && (await q.subnetOwnerHotkey(n)).toString() === ownerHot.address) netuid = n
if (netuid < 0) throw new Error('no Flux subnet on this chain; run flux demo first')
console.log('netuid', netuid, 'GammaEnabled', (await q.gammaEnabled()).toString(), 'SubnetGammaEnabled', (await q.subnetGammaEnabled(netuid)).toString())

await send(api.tx.balances.transferKeepAlive(oracle.address, 10n ** 9n), alice, 'fund oracle')
await send(api.tx.sudo.sudo(a.sudoSetGammaEnabled(true)), alice, 'sudo gamma on')
await send(api.tx.sudo.sudo(a.sudoSetTaoUsdPriceOracle(oracle.address)), alice, 'sudo oracle')
await send(api.tx.sudo.sudo(a.sudoSetAdminFreezeWindow(0)), alice, 'freeze window 0')
await send(a.sudoSetSubnetGammaEnabled(netuid, true), ownerCold, 'owner subnet gamma on')
console.log('enabled: GammaEnabled', (await q.gammaEnabled()).toString(), 'SubnetGammaEnabled', (await q.subnetGammaEnabled(netuid)).toString())
const fed = await send(t.feedTaoUsdPrice(400n * 10n ** 9n), oracle, 'feed price')
console.log('price fed', ev(fed, 'TaoUsdPriceFed'), 'state', JSON.stringify((await q.taoUsdPrice()).toJSON()))
const url = 'http://127.0.0.1:8080/services.json'
const svc = await send(t.setService(netuid, ownerHot.address, url), ownerCold, 'setService')
console.log('service set', ev(svc, 'ServiceSet'))
const quote = await (api.call as any).gammaRuntimeApi?.quoteMintGamma?.(netuid, 10n ** 9n).catch((e: Error) => `n/a (${e.message.slice(0, 60)})`)
console.log('quote for 1 TAO', JSON.stringify(quote?.toJSON?.() ?? quote))
const mint = await send(t.mintGamma(spender.address, netuid, 10n ** 9n, 0, null), cust, 'mintGamma')
console.log('minted', ev(mint, 'GammaMinted'))
console.log('deposit', JSON.stringify((await q.gammaDeposits(netuid, spender.address)).toJSON()))
const before = BigInt((await q.gammaSpent(netuid, ownerHot.address, spender.address)).toString())
const spend = await send(t.spendGamma(ownerHot.address, netuid, 5n * 10n ** 8n), spender, 'spendGamma (signed by the spending hotkey, which holds no TAO)')
console.log('spent', ev(spend, 'GammaSpent'))
const after = BigInt((await q.gammaSpent(netuid, ownerHot.address, spender.address)).toString())
console.log(`GammaSpent(netuid ${netuid}, service owner hotkey, spender) ${before} -> ${after} (delta ${Number(after - before) / 1e9} gamma)`)
console.log('RegisteredSubnetCounter', (await q.registeredSubnetCounter(netuid)).toString(), 'spender free TAO', (await api.query.system.account(spender.address)).data.free.toString())
console.log('services', JSON.stringify((await q.services.entries()).map(([k, v]: any) => [k.args.map(String), v.toHuman()])))
await api.disconnect()
