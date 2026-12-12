// Application-owned codec. The Bridge never imports this module.
import protobuf from 'protobufjs'
import { fileURLToPath } from 'node:url'
const root = protobuf.loadSync(fileURLToPath(new URL('./schema/quote.proto', import.meta.url)))
const Request = root.lookupType('bridgepoc.QuoteRequest')
const Response = root.lookupType('bridgepoc.QuoteResponse')
export function encodeQuote() {
  return Request.encode(Request.fromObject({ accountId: '9223372036854775807', quantity: 2, attachment: Uint8Array.of(0, 255) })).finish()
}
export function decodeQuote(bytes) { return Response.toObject(Response.decode(bytes), { longs: String, bytes: Array }) }
