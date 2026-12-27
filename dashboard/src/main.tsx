import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'

// ---- data shape served by GET /v1/dashboard ----
type Unit = 'tao' | 'gamma'
interface Call { uid: number; pass: boolean; score: number; reason: string; latencyMs: number; status: string; chosen: boolean }
interface Req { id: string; at: string; answered: boolean; unit: Unit; charged: number; calls: Call[] }
interface Miner { uid: number; hotkey: string; calls: number; passes: number; score: number | null; latencyMs: number | null; weight: number | null; incentive: number | null; lastFailure: string | null }
interface LineItem { description: string; quantity: number; unit_price: number; amount: number }
interface Invoice { vendor?: string; invoice_number?: string; date?: string; currency?: string; line_items?: LineItem[]; total?: number }
interface LiveAnswer { uid: number; hotkey: string; pass: boolean; score: number; reason: string; latencyMs: number; chosen: boolean; status: string; signature: string; answer: Invoice | null }
interface TxRef { block: number; blockHash: string | null; txHash: string | null; call?: string }
interface Live {
  id: string; at: string; text: string | null; unit: Unit; charged: number
  payment: TxRef | null; weightsTx: TxRef | null
  answers: LiveAnswer[]
  weights: { setAt: number | null; setAtTime: string | null; afterRequest: boolean; shares: { uid: number; share: number }[]; incentive: { uid: number; share: number }[]; validatorState: string | null }
}
interface Snapshot {
  live: Live | null
  service: { netuid: number; role: 'owner' | 'validator'; hotkey: string; checker: string; priceTao: number; priceGamma: number; block: number; explorer: string }
  totals: { requests: number; answered: number; passRate: number | null; answers: number; revenue: { tao: number; gamma: number }; customers: number }
  miners: Miner[]
  requests: Req[]
  customers: { account: string; unit: Unit; remaining: number; spent: number }[]
  validator: { uid: number | null; weightsSetAt: number | null; trusted: boolean | null; verifiedReceipts: number | null; rejectedReceipts: number | null; note: string | null }
}

// ---- formatting ----
const int = new Intl.NumberFormat('en-US')
const pct = (x: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`)
const amount = (x: number, unit: Unit) => (unit === 'gamma' ? `$${x.toFixed(2)}` : `${trim(x)} TAO`)
const trim = (x: number) => (x === 0 ? '0' : x.toFixed(4).replace(/0+$/, '').replace(/\.$/, ''))
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

// ---- icons (SF-Symbols-like strokes) ----
const Check = () => <svg className="icon good" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M4.8 8.3l2.1 2.1 4.3-4.6" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
const Cross = () => <svg className="icon bad" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" /></svg>
const Chevron = () => <svg className="chev" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>

function useSnapshot() {
  const [data, setData] = useState<Snapshot | null>(null)
  const [online, setOnline] = useState(true)
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const r = await fetch('/v1/dashboard', { cache: 'no-store' })
        if (!r.ok) throw new Error(String(r.status))
        const d = (await r.json()) as Snapshot
        if (alive) { setData(d); setOnline(true) }
      } catch { if (alive) setOnline(false) }
    }
    load()
    const id = setInterval(load, 3000)
    return () => { alive = false; clearInterval(id) }
  }, [])
  return { data, online }
}

/** The header's hairline appears only once content scrolls under it. */
function useScrolled() {
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 4)
    on(); window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  return scrolled
}

function Header({ online, block }: { online: boolean; block?: number }) {
  const scrolled = useScrolled()
  return (
    <header className={`header${scrolled ? ' scrolled' : ''}`}>
      <div className="header-inner">
        <span className="wordmark">Flux</span>
        <span className="live" role="status">
          <span className={`dot${online && block ? ' on' : ''}`} />
          {online ? (block ? `Live · block ${int.format(block)}` : 'Connecting') : 'Gateway unreachable'}
        </span>
      </div>
    </header>
  )
}

function Tile({ label, value, foot, dot }: { label: string; value: string; foot: string; dot?: 'good' | 'bad' }) {
  return (
    <div className="card tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">
        {dot === 'good' && <Check />}
        {dot === 'bad' && <Cross />}
        {value}
      </div>
      <div className="tile-foot">{foot}</div>
    </div>
  )
}

// ---- the latest run: request in, both answers side by side, the check, the charge, the weights ----
const money = (x: number | undefined) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(2) : '—')
const sumLines = (inv: Invoice | null) => Math.round((inv?.line_items ?? []).reduce((a, li) => a + (Number(li.amount) || 0), 0) * 100) / 100

function AnswerColumn({ a, reference }: { a: LiveAnswer; reference: Invoice | null }) {
  const inv = a.answer
  const reported = new Set((inv?.line_items ?? []).map(li => li.description))
  const missing = a.chosen || !reference ? [] : (reference.line_items ?? []).filter(li => !reported.has(li.description))
  const sum = sumLines(inv)
  const adds = inv && typeof inv.total === 'number' && Math.abs(sum - inv.total) <= 0.01
  return (
    <div className="run-col">
      <div className="eyebrow">Answer · UID {a.uid}</div>
      <div className={`verdict ${a.pass ? 'pass' : 'fail'}`}>
        {a.pass ? <Check /> : <Cross />}
        <span>{a.pass ? (a.chosen ? 'Passed · returned to the customer' : 'Passed') : 'Rejected by the owner’s check'}</span>
      </div>
      <p className="verdict-reason">{a.pass ? '' : a.reason}</p>
      {inv ? (
        <>
          <dl className="fields">
            <dt>Vendor</dt><dd>{inv.vendor || '—'}</dd>
            <dt>Invoice</dt><dd>{inv.invoice_number || '—'}</dd>
            <dt>Date</dt><dd>{inv.date || '—'}</dd>
          </dl>
          <ul className="lines">
            {(inv.line_items ?? []).map((li, i) => (
              <li key={i}><span className="qty">{li.quantity} ×</span><span className="desc">{li.description}</span><span className="amt">{money(li.amount)}</span></li>
            ))}
            {missing.map((li, i) => (
              <li key={`m${i}`} className="missing"><span className="qty">{li.quantity} ×</span><span className="desc">{li.description}</span><span className="amt">not reported</span></li>
            ))}
          </ul>
          <div className="sums">
            <div className={`sum-row${adds ? '' : ' off'}`}>{adds ? <Check /> : <Cross />}<span>Lines add up to</span><span className="amt">{money(sum)}</span></div>
            <div className="sum-row total"><span />Total {inv.currency ?? ''}<span className="amt">{money(inv.total)}</span></div>
          </div>
        </>
      ) : <p className="muted span-body">Answer body not kept (this request wasn't sampled for audit). The signed receipt remains.</p>}
      <div className="run-meta">{a.status === 'ok' ? `${a.latencyMs} ms · score ${a.score.toFixed(2)}` : a.status} · signed {a.signature}</div>
    </div>
  )
}

/** One on-chain transaction: what it was, its block and tx hash, and a link to inspect it on the chain. */
function OnChain({ label, tx, explorer }: { label: string; tx: TxRef | null; explorer: string }) {
  if (!tx) return null
  const shortHash = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`
  return (
    <div className="chain-ref">
      <span>{label}</span>
      <span>block {int.format(tx.block)}</span>
      {tx.txHash && <span className="hash" title={tx.txHash}>tx {shortHash(tx.txHash)}</span>}
      <a href={`${explorer}${tx.blockHash ?? tx.block}`} target="_blank" rel="noreferrer">View on chain ↗</a>
    </div>
  )
}

function LiveRun({ live, explorer }: { live: Live | null; explorer: string }) {
  if (!live) {
    return (
      <section className="section" aria-labelledby="latest">
        <div className="section-head"><h2 className="section-title" id="latest">Latest run</h2></div>
        <div className="card empty"><strong>Waiting for the first paid request</strong>In a second terminal run <code>npm run flux -- request</code>.</div>
      </section>
    )
  }
  const chosen = live.answers.find(a => a.chosen) ?? null
  const ordered = [...live.answers].sort((x, y) => Number(y.chosen) - Number(x.chosen) || x.uid - y.uid)
  const w = live.weights
  const lines = (live.text ?? '').split('\n')
  const after = w.afterRequest && w.setAtTime ? Math.max(0, Math.round((Date.parse(w.setAtTime) - Date.parse(live.at)) / 1000)) : null
  return (
    <section className="section" aria-labelledby="latest">
      <div className="section-head">
        <h2 className="section-title" id="latest">Latest run</h2>
        <span className="section-note">{time(live.at)} · <a href={`#${live.id}`}>{live.id.slice(0, 12)}…</a></span>
      </div>
      <div className="card run">
        <div className="run-grid">
          <div className="run-col">
            <div className="eyebrow">Request in</div>
            {live.text ? <pre className="invoice">{lines.join('\n')}</pre> : <p className="muted invoice">Request body not kept (this request wasn't sampled for audit).</p>}
            <div className="run-meta">Sent to {live.answers.length} miners, each signed with btauth/1</div>
          </div>
          {ordered.map(a => <AnswerColumn key={a.uid} a={a} reference={chosen?.answer ?? null} />)}
        </div>
        <div className="run-foot">
          <div className="foot-cell">
            <div className="eyebrow">Charge</div>
            <div className="foot-value">{amount(live.charged, live.unit)}</div>
            <div className="foot-note">Only the passing answer is billed</div>
            <OnChain label={live.unit === 'gamma' ? 'Paid from a gamma spend' : 'Paid from a deposit'} tx={live.payment} explorer={explorer} />
          </div>
          <div className="foot-cell wide">
            <div className="eyebrow">Weights on chain</div>
            {after != null ? (
              <>
                <div className="shares">
                  {live.answers.map(a => {
                    const s = w.shares.find(x => x.uid === a.uid)?.share ?? 0
                    return (
                      <div className="share" key={a.uid}>
                        <span className="share-uid">UID {a.uid}</span>
                        <div className="track wide-track" aria-hidden="true"><div className="fill" style={{ width: `${Math.round(s * 100)}%` }} /></div>
                        <span className="share-val">{pct(s)}</span>
                      </div>
                    )
                  })}
                </div>
                <div className="foot-note">Set after this request, from verified receipts only</div>
                {w.incentive.some(x => x.share > 0) && <div className="foot-note">Incentive this epoch: {w.incentive.map(x => `UID ${x.uid} ${pct(x.share)}`).join(' · ')}</div>}
                <OnChain label={live.weightsTx?.call ?? 'set_weights'} tx={live.weightsTx} explorer={explorer} />
              </>
            ) : (
              <>
                <div className="foot-value pending"><span className="pulse" />Waiting for the validator</div>
                <div className="foot-note">{w.validatorState ?? 'Verifying receipts'}</div>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

function Tiles({ d }: { d: Snapshot }) {
  const { totals: t, validator: v, service: s } = d
  const unpaid = t.requests - t.answered
  const revenue = t.revenue.tao > 0 || t.revenue.gamma === 0 ? amount(t.revenue.tao, 'tao') : amount(t.revenue.gamma, 'gamma')
  const revenueFoot = t.revenue.tao > 0 && t.revenue.gamma > 0 ? `and ${amount(t.revenue.gamma, 'gamma')} in gamma` : `${amount(s.priceTao, 'tao')} per passing answer`
  const trust = v.trusted == null ? { value: '—', foot: 'Validator not reporting yet' }
    : v.trusted ? { value: 'Trusted', foot: v.weightsSetAt ? `Weights set at block ${int.format(v.weightsSetAt)}` : `${int.format(v.verifiedReceipts ?? 0)} receipts verified` }
    : { value: 'Not trusted', foot: v.note ?? 'Receipts rejected' }
  return (
    <div className="tiles">
      <Tile label="Requests" value={int.format(t.requests)} foot={t.requests ? `${int.format(t.answered)} answered · ${int.format(unpaid)} not charged` : 'None yet'} />
      <Tile label="Pass rate" value={pct(t.passRate)} foot={`of ${int.format(t.answers)} miner answers`} />
      <Tile label="Revenue" value={revenue} foot={revenueFoot} />
      <Tile label="Gateway" value={trust.value} foot={trust.foot} dot={v.trusted == null ? undefined : v.trusted ? 'good' : 'bad'} />
    </div>
  )
}

function Miners({ miners }: { miners: Miner[] }) {
  return (
    <section className="section" aria-labelledby="miners">
      <div className="section-head">
        <h2 className="section-title" id="miners">Miners</h2>
        <span className="section-note">Weights come only from verified, paid receipts</span>
      </div>
      <div className="card">
        {miners.length === 0 ? <div className="empty"><strong>No miners serving</strong>Miners appear once their axons are on chain.</div> : (
          <table className="table">
            <thead>
              <tr>
                <th className="col-miner">Miner</th>
                <th className="num hide-sm">Calls</th>
                <th className="num">Pass rate</th>
                <th className="num hide-sm">Score</th>
                <th className="num hide-sm">Latency</th>
                <th className="num weight">Weight</th>
                <th className="num hide-sm">Incentive</th>
              </tr>
            </thead>
            <tbody>
              {miners.map(m => (
                <tr key={m.uid}>
                  <td>
                    <div><span className="miner-name">UID {m.uid}</span> <span className="key">{m.hotkey}</span></div>
                    {m.lastFailure && m.passes < m.calls && <div className="miner-sub">Last rejected: {m.lastFailure}</div>}
                  </td>
                  <td className="num hide-sm">{int.format(m.calls)}</td>
                  <td className="num">{m.calls ? pct(m.passes / m.calls) : '—'}</td>
                  <td className="num hide-sm">{m.score == null ? '—' : m.score.toFixed(2)}</td>
                  <td className="num hide-sm">{m.latencyMs == null ? '—' : `${int.format(m.latencyMs)} ms`}</td>
                  <td className="num weight">
                    <div className="meter">
                      <div className="track" aria-hidden="true"><div className="fill" style={{ width: `${Math.round((m.weight ?? 0) * 100)}%` }} /></div>
                      <span className="meter-value">{pct(m.weight)}</span>
                      <span className="tip">Weight {m.weight == null ? 'not set' : `${(m.weight * 100).toFixed(1)}%`} · incentive {m.incentive == null ? '—' : `${(m.incentive * 100).toFixed(1)}%`}</span>
                    </div>
                  </td>
                  <td className="num hide-sm">{pct(m.incentive)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  )
}

function RequestRow({ r }: { r: Req }) {
  // a link to #<request id> opens that request's receipts (shareable)
  const [open, setOpen] = useState(() => window.location.hash === `#${r.id}`)
  const toggle = () => setOpen(o => { if (!o) history.replaceState(null, '', `#${r.id}`); return !o })
  const winner = r.calls.find(c => c.chosen)
  return (
    <li id={r.id}>
      <button className="row" aria-expanded={open} onClick={toggle}>
        <span className="time">{time(r.at)}</span>
        <span className="outcome">
          {r.answered ? <Check /> : <Cross />}
          <span>{r.answered ? `Answered by UID ${winner?.uid ?? '?'}` : 'No passing answer'}</span>
        </span>
        <span className="charged">{r.answered ? amount(r.charged, r.unit) : 'Not charged'}</span>
        <Chevron />
      </button>
      <div className={`detail${open ? ' open' : ''}`} aria-hidden={!open}>
        <div>
          <div className="calls">
            {r.calls.map(c => (
              <div className="call" key={c.uid}>
                {c.pass ? <Check /> : <Cross />}
                <span className="call-uid">UID {c.uid}</span>
                <span className="call-reason">{c.reason}{c.chosen ? ' · returned' : ''}</span>
                <span className="call-meta">{c.status === 'ok' ? `${c.score.toFixed(2)} · ${c.latencyMs} ms` : c.status}</span>
              </div>
            ))}
            <div className="id-line">{r.id} · {r.calls.length} signed receipts</div>
          </div>
        </div>
      </div>
    </li>
  )
}

function Requests({ requests }: { requests: Req[] }) {
  return (
    <section className="section" aria-labelledby="requests">
      <div className="section-head">
        <h2 className="section-title" id="requests">Requests</h2>
        <span className="section-note">{requests.length ? 'Select one to see every miner’s receipt' : ''}</span>
      </div>
      <div className="card">
        {requests.length === 0
          ? <div className="empty"><strong>No requests yet</strong>Run <code>npm run flux -- demo</code>, or call the service with <code>btcli service call</code>.</div>
          : <ul className="list">{requests.map(r => <RequestRow key={r.id} r={r} />)}</ul>}
      </div>
    </section>
  )
}

function Customers({ customers }: { customers: Snapshot['customers'] }) {
  return (
    <section className="section" aria-labelledby="customers">
      <div className="section-head">
        <h2 className="section-title" id="customers">Customers</h2>
      </div>
      <div className="card">
        {customers.length === 0 ? <div className="empty"><strong>No customers yet</strong>A balance appears after the first deposit.</div> : (
          <ul className="list">
            {customers.map(cu => (
              <li key={cu.account + cu.unit} className="cust">
                <span className="key">{cu.account}</span>
                <span className="cust-bal">{amount(cu.remaining, cu.unit)}</span>
                <span className="unit">{cu.unit === 'gamma' ? 'Gamma' : 'Test TAO'}</span>
                <span className="cust-spent">{amount(cu.spent, cu.unit)} spent</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

function App() {
  const { data, online } = useSnapshot()
  return (
    <>
      <Header online={online} block={data?.service.block} />
      <main className="page">
        <h1 className="title">{data ? `Subnet ${data.service.netuid}` : 'Flux'}</h1>
        <p className="subtitle">
          {data ? `Invoice extraction · checked by ${data.service.checker} · run by the ${data.service.role === 'owner' ? 'subnet owner' : 'validator’s service'}` : 'Connecting to the gateway…'}
        </p>
        {data && (
          <>
            <LiveRun live={data.live} explorer={data.service.explorer} />
            <Tiles d={data} />
            <Miners miners={data.miners} />
            <div className="split section">
              <Requests requests={data.requests} />
              <Customers customers={data.customers} />
            </div>
          </>
        )}
        <footer className="footer"><a href="https://github.com/Emmythefirst/flux-gateway">Flux</a> · open source</footer>
      </main>
    </>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
