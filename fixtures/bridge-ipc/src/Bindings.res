type t
type bytes
type signal
type controller
type connection = {path: string, token: string, gatewayArtifactId: string}
type options = {signal: signal}
type quote = {accountId: string, totalMinor: string, attachment: array<int>}
@module("../build/bridge/client.js") external connect: connection => promise<t> = "connectBridge"
@send external callJson: (t, string, JSON.t) => promise<JSON.t> = "callJson"
@send external callBytes: (t, string, bytes) => promise<bytes> = "callBytes"
@send external cancellableBytes: (t, string, bytes, options) => promise<bytes> = "callBytes"
@send external close: t => promise<unit> = "close"
@new external bytes: array<int> => bytes = "Uint8Array"
@get_index external byteAt: (bytes, int) => int = ""
@new external controller: unit => controller = "AbortController"
@get external signal: controller => signal = "signal"
@send external abort: controller => unit = "abort"
@val @scope("JSON") external parse: string => JSON.t = "parse"
@module("./protobuf.js") external encodeQuote: unit => bytes = "encodeQuote"
@module("./protobuf.js") external decodeQuote: bytes => quote = "decodeQuote"
