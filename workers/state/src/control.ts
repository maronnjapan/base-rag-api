import { LEDGERS, type ControlMessage, type LedgerName } from '../../shared/contracts.ts'
import type { Quota } from './quota.ts'
import { isAmount, isLedgerName, isRecord, isStopScope, isText } from './validate.ts'

/**
 * 運用の指示（管理用の Queue のメッセージ）を確かめて、台帳に伝える。
 *
 * 形の正しくないメッセージは、エラーをログに残して確認済みにする。何度やり直しても、結果が変わらないためである。
 * 台帳を呼べなかったメッセージは、Queue に配信をやり直させる。台帳の処理は、同じ指示が 2 回届いても結果が変わらない。
 * ログには、メッセージの本文と運用担当者の名前を書かない。
 */

export type ParsedControlMessage = { ok: true; message: ControlMessage } | { ok: false; problem: string }

type Command = ControlMessage['command']

/** 指示ごとに書いてよい項目。ここにない項目があるメッセージは、受け付けない。 */
const FIELDS: Record<Command, readonly string[]> = {
  stop: ['command', 'ledgers', 'scope', 'reason', 'operator'],
  resume: ['command', 'ledgers', 'scope', 'operator'],
  resolve_unknown: ['command', 'ledger', 'operationId', 'amountMicroUsd', 'operator'],
  resend_audit: ['command', 'ledgers', 'operator'],
}

/**
 * メッセージの本文を、運用の指示として確かめる。
 * 本文が文字列のときは、JSON として読む。Queue には、本文を文字列のまま送ることもできるためである。
 */
export function parseControlMessage(body: unknown): ParsedControlMessage {
  let value = body
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return invalid('invalid_json')
    }
  }
  if (!isRecord(value)) return invalid('not_an_object')
  const { command } = value
  if (typeof command !== 'string' || !Object.hasOwn(FIELDS, command)) return invalid('unknown_command')
  if (Object.keys(value).some(key => !FIELDS[command as Command].includes(key))) return invalid('unexpected_field')
  const { operator } = value
  if (!isText(operator)) return invalid('invalid_operator')

  switch (command as Command) {
    case 'stop': {
      const { ledgers, scope, reason } = value
      if (!isLedgerTarget(ledgers)) return invalid('invalid_ledgers')
      if (!isStopScope(scope)) return invalid('invalid_scope')
      if (!isText(reason)) return invalid('invalid_reason')
      return { ok: true, message: { command: 'stop', ledgers, scope, reason, operator } }
    }
    case 'resume': {
      const { ledgers, scope } = value
      if (!isLedgerTarget(ledgers)) return invalid('invalid_ledgers')
      if (!isStopScope(scope)) return invalid('invalid_scope')
      return { ok: true, message: { command: 'resume', ledgers, scope, operator } }
    }
    case 'resolve_unknown': {
      const { ledger, operationId, amountMicroUsd } = value
      if (!isLedgerName(ledger)) return invalid('invalid_ledger')
      if (!isText(operationId)) return invalid('invalid_operation_id')
      if (amountMicroUsd !== undefined && !isAmount(amountMicroUsd)) return invalid('invalid_amount')
      return { ok: true, message: { command: 'resolve_unknown', ledger, operationId, amountMicroUsd, operator } }
    }
    case 'resend_audit': {
      const { ledgers } = value
      if (!isLedgerTarget(ledgers)) return invalid('invalid_ledgers')
      return { ok: true, message: { command: 'resend_audit', ledgers, operator } }
    }
  }
}

/**
 * 指示を、対象の台帳に伝える。ログに残す結果を返す。
 * 台帳を 1 つでも呼べなければ、例外を投げる。呼べた台帳には、指示がすでに伝わっている。
 */
export async function applyControlMessage(message: ControlMessage, quotaOf: (ledger: LedgerName) => DurableObjectStub<Quota>): Promise<Record<string, unknown>> {
  switch (message.command) {
    case 'stop': {
      const ledgers = targetsOf(message.ledgers)
      const results = await Promise.all(ledgers.map(ledger => quotaOf(ledger).setStop(message.scope, message.reason, message.operator, ledger)))
      return { ledgers, changed: results.filter(result => result.changed).length }
    }
    case 'resume': {
      const ledgers = targetsOf(message.ledgers)
      const results = await Promise.all(ledgers.map(ledger => quotaOf(ledger).clearStop(message.scope, message.operator, ledger)))
      return { ledgers, changed: results.filter(result => result.changed).length }
    }
    case 'resolve_unknown': {
      const view = await quotaOf(message.ledger).resolveUnknown(message.operationId, message.amountMicroUsd, message.operator, message.ledger)
      return { ledgers: [message.ledger], operation_id: message.operationId, state: view?.state ?? 'not_found' }
    }
    case 'resend_audit': {
      const ledgers = targetsOf(message.ledgers)
      const results = await Promise.all(ledgers.map(ledger => quotaOf(ledger).resendAudit()))
      return { ledgers, resent: results.reduce((sum, result) => sum + result.resent, 0) }
    }
  }
}

/** 管理用の Queue のメッセージを、届いた順に 1 件ずつ処理する。 */
export async function handleControlBatch(batch: MessageBatch<unknown>, quotaOf: (ledger: LedgerName) => DurableObjectStub<Quota>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = parseControlMessage(message.body)
    if (!parsed.ok) {
      console.error(JSON.stringify({ event: 'control.invalid', message_id: message.id, problem: parsed.problem }))
      message.ack()
      continue
    }
    const { command } = parsed.message
    try {
      const result = await applyControlMessage(parsed.message, quotaOf)
      console.log(JSON.stringify({ event: 'control.applied', message_id: message.id, command, ...result }))
      message.ack()
    } catch (error) {
      console.error(JSON.stringify({ event: 'control.failed', message_id: message.id, command, attempts: message.attempts, message: String(error) }))
      message.retry()
    }
  }
}

function invalid(problem: string): ParsedControlMessage {
  return { ok: false, problem }
}

/** `all` か、台帳の名前を 1 つ以上並べた配列。 */
function isLedgerTarget(value: unknown): value is LedgerName[] | 'all' {
  return value === 'all' || (Array.isArray(value) && value.length > 0 && value.every(isLedgerName))
}

function targetsOf(ledgers: LedgerName[] | 'all'): LedgerName[] {
  return ledgers === 'all' ? [...LEDGERS] : [...new Set(ledgers)]
}
