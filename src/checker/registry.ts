// The checkers Flux ships, by name (`checker` in the config). A subnet owner's own checker goes here too.
import type { Checker } from './types.ts'
import { invoiceChecker } from '../examples/invoice/checker.ts'
import { consensusChecker } from '../examples/consensus/checker.ts'

export type CheckerName = 'invoice' | 'consensus'
export function checkerFor(name: CheckerName | undefined): Checker<any, any> {
  if (!name || name === 'invoice') return invoiceChecker
  if (name === 'consensus') return consensusChecker()
  throw new Error(`unknown checker "${name}" (invoice | consensus)`)
}
