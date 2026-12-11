import { readFileSync } from 'node:fs'

export function getLabel() {
  return 'users-local'
}

export function readSchemaLabel() {
  return JSON.parse(readFileSync(new URL('../../assets/schema.json', import.meta.url), 'utf8')).label
}

export function readTemplateLabel() {
  return readFileSync(new URL('../../assets/template.txt', import.meta.url), 'utf8').trim()
}
