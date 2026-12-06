import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { expect, test } from 'vitest'

const schemaUrl = new URL('../../../../scripts/sql/schema.sql', import.meta.url)
const migrationUrl = new URL('../../../../scripts/sql/migrations/0001_init.sql', import.meta.url)

test('0001_init 与已发布的 schema.sql 一致，避免迁移基线漂移', () => {
  const normalize = (value: string) => value.replaceAll('\r\n', '\n')
  const schema = normalize(readFileSync(schemaUrl, 'utf8'))
  const migration = normalize(readFileSync(migrationUrl, 'utf8'))
  expect(migration).toBe(schema)
  expect(migration).toContain('CREATE TABLE schema_migration')
  expect(migration).toContain("INSERT INTO schema_migration (version, name, applied_at) VALUES (1, '0001_init'")
})
