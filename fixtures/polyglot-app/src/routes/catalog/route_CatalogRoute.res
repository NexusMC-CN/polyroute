type reply
@send external send: (reply, string) => unit = "send"

let get = (_request, reply) => reply->send("rescript-catalog")
