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

// Native Duplex and async iterator; flow control stays in the Node Bridge.
type stream
type reader
type chunk = {done: bool, value?: bytes}
type handlerContext = {signal: abortSignal}
@send external stream: (t, string) => stream = "stream"
@send external streamWithOptions: (t, string, callOptions) => stream = "stream"
@send external reader: stream => reader = "iterator"
@send external readStream: reader => promise<chunk> = "next"
@send external registerJson: (t, string, (JSON.t, handlerContext) => promise<JSON.t>) => unit = "registerJson"
@send external registerBytes: (t, string, (bytes, handlerContext) => promise<bytes>) => unit = "registerBytes"
@send external registerStream: (t, string, (stream, handlerContext) => promise<unit>) => unit = "registerStream"

let writeStream: (stream, bytes) => promise<unit> = %raw(
  "(stream, bytes) => new Promise((resolve, reject) => stream.write(bytes, error => error ? reject(error) : resolve()))"
)
let endStream: stream => promise<unit> = %raw(
  "stream => new Promise((resolve, reject) => stream.end(error => error ? reject(error) : resolve()))"
)
let cancelStream: stream => unit = %raw("stream => { stream.destroy(); }")
// Wait for protocol completion as well as readable EOF and writable finish.
let completeStream: stream => promise<unit> = %raw(
  "stream => new Promise((resolve, reject) => { const done = () => { stream.off('error', fail); stream.off('close', done); if (stream.errored) reject(stream.errored); else if (stream.readableEnded && stream.writableFinished) resolve(); else reject(Object.assign(new Error('Bridge stream closed before completion'), {code:'ERR_STREAM_PREMATURE_CLOSE'})); }; const fail = error => { stream.off('error', fail); stream.off('close', done); reject(error); }; if (stream.closed) done(); else { stream.once('error', fail); stream.once('close', done); } })"
)
