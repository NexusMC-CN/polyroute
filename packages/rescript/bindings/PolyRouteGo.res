// The runtime supplies this same Node client to TypeScript and native plugins.
type t
type server
type response
type abortSignal
type abortController

type requestOptions = {
  method: string,
  path: string,
  json?: JSON.t,
  timeoutMs?: int,
  signal?: abortSignal,
}

@new external abortController: unit => abortController = "AbortController"
@get external signal: abortController => abortSignal = "signal"
@send external abort: abortController => unit = "abort"

@get external server: PolyRoute.request<'params, 'query, 'body> => server = "server"
@get external client: server => option<t> = "polyrouteGo"
@send external request: (t, requestOptions) => promise<response> = "request"
@send external json: response => promise<JSON.t> = "json"
@send external text: response => promise<string> = "text"
@get external status: response => int = "status"
