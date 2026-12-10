/**
 * v2.5.0 认知层：只有常量和 JSDoc 类型，没有逻辑。
 *
 * 取值来自 docs/cognitive-layer-design.md 第 4/5/7 节；这里不定义行为，
 * 也不 import 任何东西——类型文件被谁 import 都不该有副作用。
 */

/** sidecar 里每行的 schema 版本 */
export const SCHEMA_VERSION = 1

/** claim 的断言类型（设计文档之外的一份粗分类，Phase 0 只占位） */
export const CLAIM_TYPES = [
  'fact',
  'opinion',
  'inference',
  'preference',
  'rule',
  'hypothesis',
  'decision',
]

/** claim 生命周期状态（设计第 6 节） */
export const CLAIM_STATUS = [
  'candidate',
  'supported',
  'disputed',
  'retracted',
  'superseded',
  'forgotten',
]

/**
 * 关系种类（8 种，顺序即协议里的顺序）。
 * 设计文档第 7 节另外提过 same_as / about / temporally_precedes——那些不进协议，
 * 将来要用就单开常量，别混进来。
 */
export const RELATION_TYPES = [
  'supports',
  'contradicts',
  'refines',
  'supersedes',
  'depends_on',
  'derived_from',
  'condition_of',
  'alternative_to',
]

/** L4 决策结果 */
export const DECISIONS = ['USE', 'VERIFY', 'IGNORE', 'CONFLICT']

/**
 * L5 反馈信号：这条记忆**用得怎样**，不是用户做了什么动作。
 * 用户动作（撤回 / 人工审核）在 REVIEW_ACTIONS，别往这里塞。
 */
export const FEEDBACK_KINDS = [
  'helpful',
  'harmful',
  'stale',
  'incorrect',
  'conflict',
  'unused',
  'unknown',
]

/** 人工处置动作（设计第 9 节的撤回 / 人工审核）；和 FEEDBACK_KINDS 是两回事 */
export const REVIEW_ACTIONS = ['user_retracted', 'human_review']

/**
 * @typedef {object} Evidence
 * @property {number} schema_version
 * @property {string} evidence_id
 * @property {'user_quote'|'l0_record'|'model_extraction'|'model_inference'|'human_confirmation'|'external_observation'} kind
 * @property {'user'|'assistant'|'human_operator'|'unknown'} authorship
 * @property {{type:string, session_id?:string, turn_id?:string, record_id?:string|null}} source
 * @property {{text?:string, sha256:string, locator?:string}} content_ref
 * @property {string} captured_at ISO 8601 UTC
 * @property {string} captured_by
 * @property {'direct'|'recorded'|'extracted'|'inferred'|'human'} confidence
 * @property {'active'|'privacy_blocked'|'forgotten'} privacy_state
 */

/**
 * @typedef {object} Claim
 * @property {number} schema_version
 * @property {string} claim_id
 * @property {string} text
 * @property {string} subject
 * @property {string} predicate
 * @property {string} object
 * @property {string} scope
 * @property {'positive'|'negative'|'unknown'} polarity
 * @property {'candidate'|'supported'|'disputed'|'retracted'|'superseded'|'forgotten'} status
 * @property {'explicit'|'extracted'|'inferred'|'human_confirmed'} assertion_type
 * @property {string[]} evidence_ids
 * @property {string} created_at
 * @property {string} created_by
 * @property {number} confidence 抽取置信度，不是事实概率
 * @property {string} history_head
 */

/**
 * @typedef {object} Relation
 * @property {number} schema_version
 * @property {string} relation_id
 * @property {string} from_claim_id
 * @property {'supports'|'contradicts'|'refines'|'supersedes'|'depends_on'|'derived_from'|'condition_of'|'alternative_to'} type
 * @property {string} to_claim_id
 * @property {boolean} directional
 * @property {string} status
 * @property {string[]} evidence_ids
 * @property {string} created_at
 * @property {string} created_by
 */

/**
 * @typedef {object} Decision
 * @property {number} schema_version
 * @property {string} decision_id
 * @property {{task_id:string, text_hash:string, intent:string}} task
 * @property {string[]} candidate_claim_ids
 * @property {{claim_id:string, result:'USE'|'VERIFY'|'IGNORE'|'CONFLICT', reason_codes:string[], evidence_ids:string[], score:number}[]} outcomes
 * @property {{chars:number, allocated:number}} budget
 * @property {string} rule_version
 * @property {string} created_at
 */

/**
 * @typedef {object} Injection
 * @property {number} schema_version
 * @property {string} injection_id
 * @property {string} decision_id
 * @property {string[]} claim_ids
 * @property {string} rendered_hash
 * @property {number} rendered_chars
 * @property {'shadow'|'active'|'manual'} channel
 * @property {string} created_at
 * @property {string} rule_version
 */

/**
 * @typedef {object} Feedback
 * @property {number} schema_version
 * @property {string} feedback_id
 * @property {string} injection_id
 * @property {string} claim_id
 * @property {'helpful'|'harmful'|'stale'|'incorrect'|'conflict'|'unused'|'unknown'} signal
 * @property {string} value
 * @property {string} [source_evidence_id]
 * @property {string} observed_at
 * @property {string} captured_by
 */
