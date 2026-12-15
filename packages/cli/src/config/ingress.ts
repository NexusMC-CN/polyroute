import { isIP } from 'node:net'

export interface IngressOptions { trustedProxies?: readonly string[] }

function addressBits(address: string, family: number): bigint {
  if (family === 4) return address.split('.').reduce((value, part) => value * 256n + BigInt(part), 0n)
  let expanded = address
  if (expanded.includes('.')) {
    const split = expanded.lastIndexOf(':')
    const ipv4 = addressBits(expanded.slice(split + 1), 4)
    expanded = expanded.slice(0, split + 1) + (ipv4 >> 16n).toString(16) + ':' + (ipv4 & 65535n).toString(16)
  }
  const halves = expanded.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const groups = halves.length === 1 ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return groups.reduce((value, part) => value * 65536n + BigInt('0x' + part), 0n)
}

export function resolveIngress(value: unknown): Required<IngressOptions> {
  if (value === undefined) return { trustedProxies: [] }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ingress must be an object')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => key !== 'trustedProxies')) throw new Error('Unknown ingress configuration field')
  const list = input.trustedProxies === undefined ? [] : input.trustedProxies
  if (!Array.isArray(list)) throw new Error('ingress.trustedProxies must be an array of IP addresses or networks')
  const trustedProxies = list.map((entry: unknown) => {
    const invalid = () => new Error('Invalid ingress.trustedProxies IP address or canonical CIDR')
    if (typeof entry !== 'string' || entry.includes('%')) throw invalid()
    const parts = entry.split('/')
    const address = parts[0]!
    const family = isIP(address)
    if (!family || parts.length > 2) throw invalid()
    if (parts.length === 2) {
      const bits = family === 4 ? 32 : 128
      if (!/^(0|[1-9][0-9]*)$/.test(parts[1]!)) throw invalid()
      const prefix = Number(parts[1])
      if (prefix > bits || (addressBits(address, family) & ((1n << BigInt(bits - prefix)) - 1n)) !== 0n) throw invalid()
    }
    return entry
  })
  return { trustedProxies }
}
