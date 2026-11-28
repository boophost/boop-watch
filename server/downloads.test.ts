// Run: npx tsx --test server/downloads.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { overlap } from './downloads.js'

const MOON = ['moon', 'knight']

test('a trailing common word alone does not match (Moon Knight vs Heavy Knight)', () => {
  assert.equal(overlap('The Exiled Heavy Knight Knows How to Game the System', MOON), 0)
  assert.equal(
    overlap('[ToonsHub] The Exiled Heavy Knight Knows How to Game the System S01E18 1080p CR WEB-DL', MOON),
    0,
  )
})

test('the real title still matches', () => {
  assert.equal(overlap('Moon.Knight.S01E03.1080p.WEB.H264', MOON), 1)
  assert.equal(overlap('Moon Knight', MOON), 1)
})

test('a lone leading word still matches (Inuyashiki - 10)', () => {
  assert.ok(overlap('[Group] Inuyashiki - 10 [1080p]', ['inuyashiki', 'last', 'hero']) >= 0.5)
})

test('Lucky Star does not steal Re:Zero', () => {
  assert.ok(overlap('Re:ZERO -Starting Life in Another World-', ['lucky', 'star']) < 0.5)
})

test('several matching words without the leading one still match', () => {
  const gundam = ['mobile', 'suit', 'gundam', 'witch', 'from', 'mercury']
  assert.ok(overlap('[Sub] Gundam The Witch from Mercury - 05', gundam) >= 0.6)
})
