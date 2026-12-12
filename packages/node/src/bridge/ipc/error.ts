export type IpcErrorKind = 'input' | 'business' | 'timeout' | 'cancelled' | 'overload' | 'protocol' | 'unavailable'
export class IpcBridgeError extends Error {
  constructor(readonly kind: IpcErrorKind, message: string, readonly code = '') { super(message); this.name = 'IpcBridgeError' }
}
