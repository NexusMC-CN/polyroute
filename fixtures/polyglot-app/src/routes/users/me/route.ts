import { userLabel } from '../../../user-label.js'

interface Reply {
  header(name: string, value: string): Reply
  send(payload?: unknown): void
}

export function GET(_request: unknown, reply: Reply) {
  reply.header('x-route-handler', 'typescript-get').send({ language: 'typescript', user: userLabel, pid: process.pid })
}

export function OPTIONS(_request: unknown, reply: Reply) {
  reply.header('x-route-handler', 'typescript-options').send()
}
