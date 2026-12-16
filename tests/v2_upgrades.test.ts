import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRelationshipEvents,
  applyStoryTimeDecay,
  evaluateSecretUnlocks,
  highestEligibleStage,
} from '../src/modules/relationship/engine.js';
import { buildTensionDirectives, compilePrompt, describeAttributeBand } from '../src/modules/prompt_compiler/compiler.js';
import { loadDemo, makeCharacterState, makeWorldAt } from './helpers.js';

test('v2.0 升级：初识低好感强行调情触发反噬并返回尴尬情绪覆盖', () => {
  const { cards } = loadDemo();
  const state = makeCharacterState(cards.char_lin);
  state.relationship.attributes.affection = 20;
  state.relationship.attributes.security = 20;

  const res = applyRelationshipEvents({
    sessionId: 's_v2',
    swipeId: 'sw_1',
    characterState: state,
    events: [{ type: 'romantic_interaction', importance: 1.0, confidence: 0.9, evidence_quote: '走，跟我回家' }],
    turnId: 1,
    worldAbsMinutes: 600,
  });

  assert.equal(res.deltas.length, 1);
  assert.equal(res.deltas[0].event_label, '越级调情反噬');
  assert.ok(state.relationship.attributes.affection < 20);
  assert.ok(state.relationship.attributes.security < 20);
  assert.equal(res.emotion_override?.primary, 'embarrassed');
});

test('v2.0 升级：platonic_only 模式锁定欲望上限并禁止进入恋爱阶段', () => {
  const { cards } = loadDemo();
  const state = makeCharacterState(cards.char_lin);
  state.relationship.desire_mode = 'platonic_only';
  state.relationship.attributes = {
    affection: 90,
    trust: 90,
    attachment: 80,
    desire: 10,
    respect: 80,
    security: 80,
    familiarity: 80,
    possessiveness: 10,
  };
  state.relationship.flags = ['relationship_confirmed', 'major_shared_experience'];

  const stage = highestEligibleStage(state.relationship.attributes, state.relationship.flags, undefined, 'platonic_only');
  assert.equal(stage, 'close_friend');
});

test('v2.0 升级：单回合累计增量封顶与角色卡 custom_events 生效', () => {
  const { cards } = loadDemo();
  const state = makeCharacterState(cards.char_lin);
  state.relationship.attributes.affection = 40;
  state.relationship.attributes.security = 40;

  const res = applyRelationshipEvents({
    sessionId: 's_v2',
    swipeId: 'sw_2',
    characterState: state,
    events: [
      { type: 'hot_noodle_soup', importance: 1.5, confidence: 0.95, evidence_quote: '陪她去吃了一碗热汤面' },
      { type: 'emotional_support', importance: 1.5, confidence: 0.95, evidence_quote: '认真听她讲完竞标压力' },
      { type: 'gift_or_thoughtful_act', importance: 1.5, confidence: 0.95, evidence_quote: '顺手买了暖手宝' },
    ],
    turnId: 2,
    worldAbsMinutes: 700,
    customEvents: cards.char_lin.custom_events,
  });

  assert.equal(res.deltas.length, 3);
  assert.ok(res.deltas.some((d) => d.event_type === 'hot_noodle_soup'));
  // 单回合普通事件累计涨幅不得超过 8
  assert.ok(state.relationship.attributes.affection - 40 <= 8.01);
});

test('v2.0 升级：秘密自动解锁（hidden -> hinted）与剧情时间自然衰减', () => {
  const { cards } = loadDemo();
  const state = makeCharacterState(cards.char_lin);
  assert.equal(evaluateSecretUnlocks(state, cards.char_lin).length, 0);

  state.relationship.attributes.trust = 55;
  state.relationship.attributes.security = 50;
  const unlocked = evaluateSecretUnlocks(state, cards.char_lin);
  assert.deepEqual(unlocked, ['lin_secret_stage_fear']);
  assert.equal(state.secrets.find((s) => s.secret_id === 'lin_secret_stage_fear')?.status, 'hinted');
  assert.equal(state.secrets.find((s) => s.secret_id === 'lin_secret_resignation')?.status, 'hidden');

  // 跨 14 天自然衰减：trust 不掉，affection 温和衰减
  state.relationship.attributes.affection = 60;
  const trustBefore = state.relationship.attributes.trust;
  const decayed = applyStoryTimeDecay(state, 14);
  assert.ok((decayed.affection ?? 0) < 0);
  assert.equal(state.relationship.attributes.trust, trustBefore);
});

test('v2.0 升级：提示词不裸露原始浮点数值、支持地名解析与高好感生气张力', () => {
  const { cards } = loadDemo();
  const state = makeCharacterState(cards.char_lin);
  state.relationship.attributes.affection = 72.5;
  state.emotion = { primary: 'angry', secondary: null, intensity: 65, duration_turns: 2, neutral: false };

  const tension = buildTensionDirectives(state.relationship, state.emotion).join('；');
  assert.match(tension, /底色仍是珍视这段关系/);
  assert.match(describeAttributeBand('affection', 72.5), /明显偏爱柔和/);

  const compiled = compilePrompt({
    channel: 'face_to_face',
    playerName: '旅人',
    worldName: '潮汐湾',
    world: makeWorldAt(900),
    playerLocation: { id: 'place_blue_cafe', name: '蓝鲸咖啡馆' },
    character: cards.char_lin,
    characterState: state,
    characterLocation: { id: 'place_blue_cafe', name: '蓝鲸咖啡馆' },
    promises: [
      {
        promise_id: 'p1',
        character_id: 'char_lin',
        content: '一起看方案',
        made_by: 'player',
        target_day: 2,
        target_time_minutes: 900,
        target_end_minutes: 960,
        target_location_id: 'place_blue_cafe',
        status: 'active',
        created_turn_id: 1,
        created_abs_minutes: 600,
      },
    ],
    memories: [],
    history: [{ role: 'user', content: '你还在生气吗？' }],
    resolveLocationName: (id) => (id === 'place_blue_cafe' ? '蓝鲸咖啡馆' : id),
  });

  const relSlot = compiled.slot_reports.find((s) => s.key === 'relationship')!.content;
  assert.doesNotMatch(relSlot, /72\.5/);
  assert.match(relSlot, /明显偏爱柔和/);

  const promiseSlot = compiled.slot_reports.find((s) => s.key === 'promises')!.content;
  assert.match(promiseSlot, /地点：蓝鲸咖啡馆/);
  assert.doesNotMatch(promiseSlot, /place_blue_cafe/);
});
