type result = {json: JSON.t, bytes: array<int>, cancelled: bool, quote: Bindings.quote}
let run = async connection => {
  let client = await Bindings.connect(connection)
  let json = await Bindings.callJson(client, "echo.json", Bindings.parse(`{"language":"rescript"}`))
  let bytes = await Bindings.callBytes(client, "echo.bytes", Bindings.bytes([0, 255]))
  let controller = Bindings.controller()
  let pending = Bindings.cancellableBytes(client, "wait.bytes", Bindings.bytes([]), {signal: Bindings.signal(controller)})
  Bindings.abort(controller)
  let cancelled = try {let _ = await pending; false} catch {| _ => true}
  let quoteBytes = await Bindings.callBytes(client, "pricing.quote", Bindings.encodeQuote())
  let quote = Bindings.decodeQuote(quoteBytes)
  await Bindings.close(client)
  {json, bytes: [Bindings.byteAt(bytes, 0), Bindings.byteAt(bytes, 1)], cancelled, quote}
}
