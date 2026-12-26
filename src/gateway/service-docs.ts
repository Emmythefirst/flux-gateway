// Documents for the Bittensor subnet-service standard (subtensor docs/guides/services.mdx).
// The subnet owner publishes the services document's url on chain with `set_service`, so
// `btcli service list/show/call/balance/key` and the Python SDK can find and use Flux.

const INVOICE_EXAMPLE = 'INVOICE INV-2026-1042\nVendor: Acme Paper Co.\nDate: 2026-12-01\nCurrency: USD\n\nQty  Description                    Unit     Amount\n3    A4 paper ream                  4.50      13.50\n\nTOTAL DUE: 13.50'

export function servicesDocument(base: string, netuid: number, serviceHotkey: string) {
  return {
    version: 1,
    name: 'Flux invoice extraction',
    description: 'Structured fields from invoice text. Every miner answer is checked (schema, line maths, total, grounding in the text) before it is returned, and you pay only for an answer that passes.',
    publishers: [{ netuid, hotkey: serviceHotkey }],
    services: [{ type: 'openapi', endpoint: `${base}/openapi.json` }],
    payments: [{ type: 'gamma', signature: 'btauth/1', balance: `${base}/v1/gamma/balance` }],
    pricing: `${base}/pricing.json`,
    docs: 'https://github.com/Emmythefirst/flux-gateway',
    keys: { create: { operationId: 'createApiKey' } },
  }
}

export function openApiSpec(base: string) {
  const err = { type: 'object', properties: { error: { type: 'string' } } }
  return {
    openapi: '3.1.0',
    info: { title: 'Flux invoice extraction', version: '0.1.0', description: 'A Flux gateway in front of a Bittensor subnet. Requests are signed with btauth/1 by the hotkey that spent gamma at this service, or carry an API key from createApiKey.' },
    servers: [{ url: `${base}/v1` }],
    tags: [{ name: 'Invoices', description: 'Extract structured fields from invoice text.' }, { name: 'Account', description: 'Balance and API keys for your hotkey.' }],
    components: {
      securitySchemes: {
        btauth: { type: 'apiKey', in: 'header', name: 'X-Bittensor-Signature', description: 'btauth/1 signed request; the signing hotkey pays with gamma it spent at this service.' },
      },
    },
    security: [{ btauth: [] }],
    paths: {
      '/extract': {
        post: {
          operationId: 'extractInvoice',
          summary: 'Extract vendor, invoice number, date, currency, line items and total from invoice text',
          description: 'Sent to every miner; each answer is checked and the best passing one is returned. Charged only if an answer passes. Optional Idempotency-Key header: a repeat returns the first result and is not charged again.',
          tags: ['Invoices'],
          security: [{ btauth: [] }],
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, description: 'Any unique string. Repeating a request with the same key returns the first result and is not charged again.', schema: { type: 'string', maxLength: 200 } }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'The invoice text, up to 32000 characters.', example: INVOICE_EXAMPLE } } } } },
          },
          responses: {
            '200': { description: 'The checked answer, the miner that gave it, what was charged, and signed receipts for every miner call.', content: { 'application/json': { schema: { type: 'object' } } } },
            '402': { description: 'insufficient_balance: spend gamma at this service first.', content: { 'application/json': { schema: err } } },
            '502': { description: 'no_passing_answer: no miner gave an answer that passed the check. Not charged.', content: { 'application/json': { schema: err } } },
          },
        },
      },
      '/keys': {
        post: {
          operationId: 'createApiKey',
          summary: 'Create an API key paid from your hotkey\'s gamma',
          description: 'The key is used as `Authorization: Bearer <key>` on POST /v1/extract by tools that cannot sign requests. It draws on the signing hotkey\'s gamma balance at this service.',
          tags: ['Account'],
          security: [{ btauth: [] }],
          responses: { '201': { description: 'The key, shown once.', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/balance': {
        get: {
          operationId: 'getBalance',
          summary: 'Your balance at this service',
          tags: ['Account'],
          security: [{ btauth: [] }],
          responses: { '200': { description: 'credited_usd, used_usd, remaining_usd', content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/info': {
        get: { operationId: 'getInfo', summary: 'Subnet, service hotkey, price and miners', tags: ['Account'], security: [], responses: { '200': { description: 'Service information', content: { 'application/json': { schema: { type: 'object' } } } } } },
      },
    },
  }
}

export function pricingDocument(priceGammaUnits: number, priceRao: number) {
  return {
    currency: 'USD',
    operations: {
      extractInvoice: { price_usd: (priceGammaUnits / 1e9).toFixed(2), price_gamma: String(priceGammaUnits / 1e9), charged: 'only when an answer passes the check' },
    },
    alternatives: { api_key_with_test_tao: { price_tao: String(priceRao / 1e9) } },
  }
}
