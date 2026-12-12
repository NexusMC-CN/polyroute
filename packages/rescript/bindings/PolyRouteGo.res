// Supplied by the Node Runtime after the private IPC handshake succeeds.
type t
type server
type bytes
type abortSignal
type abortController

type callOptions = {
  timeoutMs?: int,
  signal?: abortSignal,
}

@new external abortController: unit => abortController = "AbortController"
@get external signal: abortController => abortSignal = "signal"
@send external abort: abortController => unit = "abort"
@new external bytes: array<int> => bytes = "Uint8Array"
@get external byteLength: bytes => int = "byteLength"
@get_index external byteAt: (bytes, int) => int = ""

@get external server: PolyRoute.request<'params, 'query, 'body> => server = "server"
@get external client: server => option<t> = "polyrouteGo"
@send external callJson: (t, string, JSON.t) => promise<JSON.t> = "callJson"
@send external callJsonWithOptions: (t, string, JSON.t, callOptions) => promise<JSON.t> = "callJson"
@send external callBytes: (t, string, bytes) => promise<bytes> = "callBytes"
@send external callBytesWithOptions: (t, string, bytes, callOptions) => promise<bytes> = "callBytes"
@send external close: t => promise<unit> = "close"
