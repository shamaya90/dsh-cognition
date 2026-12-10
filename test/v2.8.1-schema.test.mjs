/**
 * v0.8.1：输出 schema 的「行内放宽」回归。
 * 根保持 strict；任何 return 行里的 object 允许未声明字段——多一个字段不该让整条结果被拒。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTools, relaxRowSchemas } from '../lib/index.js'
import { resolveConfig } from '../lib/config.js'

const cfg = resolveConfig({})

/** 极简 JSON Schema 校验：type / properties / required / items / additionalProperties */
function validate(schema, value, path = '$') {
  const errors = []
  if (!schema || typeof schema !== 'object') return errors
  const type = schema.type
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return [path + ' 不是对象']
    }
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!(key in value)) errors.push(path + '.' + key + ' 缺失')
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) errors.push(...validate(sub, value[key], path + '.' + key))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(path + '.' + key + ' 是未声明字段')
      }
    }
    return errors
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [path + ' 不是数组']
    value.forEach((item, i) => errors.push(...validate(schema.items, item, path + '[' + i + ']')))
    return errors
  }
  if (type === 'string' && typeof value !== 'string') errors.push(path + ' 不是字符串')
  if (type === 'number' && typeof value !== 'number') errors.push(path + ' 不是数字')
  if (type === 'boolean' && typeof value !== 'boolean') errors.push(path + ' 不是布尔')
  return errors
}

/** 按 schema 造一条带「未声明字段」的返回：行内 object 都塞一个 __extra */
function sampleOf(schema, isRoot = true) {
  if (!schema || typeof schema !== 'object') return undefined
  const type = schema.type
  if (type === 'object') {
    const out = {}
    for (const [key, sub] of Object.entries(schema.properties || {})) out[key] = sampleOf(sub, false)
    if (!isRoot) out.__extra = '未声明字段'
    return out
  }
  if (type === 'array') return [sampleOf(schema.items, false)]
  if (type === 'string') return isRoot ? 'x' : 'x'
  if (type === 'number') return 1
  if (type === 'boolean') return true
  return null
}

/** 收集所有嵌套（非根）的 object schema */
function nestedObjects(schema, isRoot = true, out = []) {
  if (!schema || typeof schema !== 'object') return out
  if (Array.isArray(schema)) {
    schema.forEach((item) => nestedObjects(item, false, out))
    return out
  }
  if (schema.type === 'object' && !isRoot) out.push(schema)
  for (const value of Object.values(schema)) nestedObjects(value, false, out)
  return out
}

test('每个工具的根 schema 仍 strict，行内 object 一律 additionalProperties: true', () => {
  const tools = createTools(cfg)
  assert.equal(tools.length, 23)
  for (const tool of tools) {
    assert.ok(tool.output && tool.output.schema, tool.name + ' 没有 output.schema')
    assert.equal(tool.output.schema.additionalProperties, false, tool.name + ' 根应保持 strict')
    const rows = nestedObjects(tool.output.schema)
    for (const row of rows) {
      assert.equal(row.additionalProperties, true, tool.name + ' 的行内 object 没放宽')
    }
  }
})

test('每个工具：造一条带未声明字段的返回，schema 校验通过', () => {
  const tools = createTools(cfg)
  for (const tool of tools) {
    const sample = sampleOf(tool.output.schema, true)
    const errors = validate(tool.output.schema, sample)
    assert.deepEqual(errors, [], tool.name + '：' + errors.join(' / '))
  }
})

test('cog_shadow_compare：各组行都声明 apply / mention 四个字段且放得下陌生字段', () => {
  const tool = createTools(cfg).find((t) => t.name === 'cog_shadow_compare')
  const schema = tool.output.schema
  const groups = ['used', 'applied', 'mentioned', 'suppressed', 'understood']
  for (const name of groups) {
    const row = schema.properties[name].items
    assert.equal(row.additionalProperties, true, name)
    for (const key of ['apply', 'apply_reason', 'mention', 'mention_reason']) {
      assert.ok(row.properties[key], name + ' 缺 ' + key)
    }
  }
  // 复现当初被拒的那条：mentioned 行带 apply_reason
  const mentioned = schema.properties.mentioned.items
  const payload = {
    claimId: 'cl_x', text: '他要求先备份', decision: 'USE',
    apply: true, apply_reason: 'task_match', mention: true, mention_reason: 'task_match',
    reasons: ['explicit_and_current'], __future_field: 1,
  }
  assert.deepEqual(validate(mentioned, payload), [])
})

test('relaxRowSchemas：不改原 schema、根 strict、嵌套 object 全开', () => {
  const original = {
    type: 'object',
    additionalProperties: false,
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' } },
        },
      },
      nested: {
        type: 'object',
        additionalProperties: false,
        properties: { deep: { type: 'object', additionalProperties: false, properties: {} } },
      },
    },
  }
  const relaxed = relaxRowSchemas(original)
  assert.equal(original.properties.items.items.additionalProperties, false, '不许改原对象')
  assert.equal(relaxed.additionalProperties, false, '根保持 strict')
  assert.equal(relaxed.properties.items.items.additionalProperties, true)
  assert.equal(relaxed.properties.nested.additionalProperties, true)
  assert.equal(relaxed.properties.nested.properties.deep.additionalProperties, true)
  assert.deepEqual(validate(relaxed, { items: [{ id: 'a', extra: 1 }], nested: { deep: { x: 1 } } }), [])
})
