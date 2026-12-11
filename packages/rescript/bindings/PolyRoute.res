// Fastify passes its native request and reply to lowercase route exports such as get.
type request<'params, 'query, 'body>
type reply

@get external params: request<'params, 'query, 'body> => 'params = "params"
@get external query: request<'params, 'query, 'body> => 'query = "query"
@get external body: request<'params, 'query, 'body> => 'body = "body"

@send external code: (reply, int) => reply = "code"
@send external header: (reply, string, string) => reply = "header"
@send external send: (reply, 'payload) => reply = "send"
