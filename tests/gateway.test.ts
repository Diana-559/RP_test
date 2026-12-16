import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  EXTRACTION_SYSTEM_PROMPT,
  MockGateway,
  OpenAiCompatibleGateway,
  buildExtractionMessages,
  normalizeExtraction,
  parseExtractionJson,
} from '../src/core/llm_gateway/gateway.js';
import type { ChatMessage, ExtractionResult, LlmRequestOptions } from '../src/types/schema.js';

test('抽取 JSON 解析：代码块围栏、前后缀文字与字段规整', () => {
  const raw = `好的，下面是结果：
\`\`\`json
{
  "is_ooc": false,
  "elapsed_minutes": 12.4,
  "events": [
    { "type": "emotional_support", "importance": 9, "confidence": 5, "reason": "安慰", "evidence_quote": "别急" },
    { "type": "", "importance": 1 },
    { "importance": 1 }
  ],
  "emotion_suggestion": { "primary": " moved ", "secondary": null, "intensity": 150, "duration_turns": 0, "confidence": 2 },
  "memory_candidate": { "summary": " 一起看方案 ", "tags": ["约定", 3], "emotional_weight": 99 },
  "promise_updates": [
    { "action": "create", "content": "一起看方案", "target_day_offset": 1, "target_time_minutes": 900.4, "duration_minutes": 5 },
    { "action": "explode" }
  ],
  "flag_candidates": [ { "flag": "trusted", "confidence": 0.8 }, { "flag": "" }, 5 ]
}
\`\`\`
以上。`;
  const parsed = parseExtractionJson(raw);
  assert.ok(parsed);
  const result = parsed as ExtractionResult;
  assert.equal(result.is_ooc, false);
  assert.equal(result.elapsed_minutes, 12);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].type, 'emotional_support');
  assert.equal(result.events[0].importance, 2);
  assert.equal(result.events[0].confidence, 1);
  assert.equal(result.emotion_suggestion?.primary, 'moved');
  assert.equal(result.emotion_suggestion?.secondary, null);
  assert.equal(result.emotion_suggestion?.intensity, 100);
  assert.equal(result.emotion_suggestion?.duration_turns, 1);
  assert.equal(result.emotion_suggestion?.confidence, 1);
  assert.equal(result.memory_candidate?.summary, '一起看方案');
  assert.deepEqual(result.memory_candidate?.tags, ['约定']);
  assert.equal(result.memory_candidate?.emotional_weight, 5);
  assert.equal(result.promise_updates?.length, 1);
  assert.equal(result.promise_updates?.[0].action, 'create');
  assert.equal(result.promise_updates?.[0].target_day_offset, 1);
  assert.equal(result.promise_updates?.[0].target_time_minutes, 900);
  assert.equal(result.promise_updates?.[0].duration_minutes, 15);
  assert.deepEqual(result.flag_candidates, [{ flag: 'trusted', confidence: 0.8 }]);

  // 解析失败 → null；非对象 → 安全空结果
  assert.equal(parseExtractionJson('完全不是 JSON'), null);
  assert.equal(parseExtractionJson(''), null);
  const empty = normalizeExtraction('oops');
  assert.equal(empty.is_ooc, false);
  assert.deepEqual(empty.events, []);
  assert.equal(empty.elapsed_minutes, 0);
  const ooc = normalizeExtraction({ is_ooc: true, events: [], elapsed_minutes: -50 });
  assert.equal(ooc.is_ooc, true);
  assert.equal(ooc.elapsed_minutes, 0);
  // 没有前后缀的纯 JSON 也可解析
  const plain = parseExtractionJson('{"is_ooc": true, "elapsed_minutes": 3}');
  assert.equal(plain?.is_ooc, true);
  assert.equal(plain?.elapsed_minutes, 3);
});

test('抽取提示词包含事件白名单与对话记录', () => {
  const messages = buildExtractionMessages({
    userText: '别急，我陪你一起看方案',
    assistantText: '……谢谢。',
    characterName: '林夏',
    contextSummary: '世界：潮汐湾；第 1 天 18:30',
  });
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, EXTRACTION_SYSTEM_PROMPT);
  for (const key of ['emotional_support', 'keep_promise', 'betrayal', 'relationship_confirmed', 'breakup']) {
    assert.ok(messages[0].content.includes(key), `白名单缺少 ${key}`);
  }
  assert.ok(messages[0].content.includes('只输出 JSON'));
  assert.ok(messages[1].content.includes('玩家：别急，我陪你一起看方案'));
  assert.ok(messages[1].content.includes('林夏：……谢谢。'));
  assert.ok(messages[1].content.includes('世界：潮汐湾；第 1 天 18:30'));
});

test('MockGateway：流式回复、手机忙碌简短、关键词抽取', async () => {
  const gateway = new MockGateway();
  const faceMessages: ChatMessage[] = [
    { role: 'system', content: '你是「林夏」。\n【通道：面对面】' },
    { role: 'user', content: '别急，方案明天我陪你一起看。' },
  ];
  let reply = '';
  for await (const chunk of gateway.streamChat(faceMessages)) reply += chunk;
  assert.ok(reply.includes('林夏'));
  assert.ok(!reply.includes('通道'));
  assert.ok(reply.length > 10);

  const phoneMessages: ChatMessage[] = [
    { role: 'system', content: '你是「林夏」。\n【通道：手机】\n你此刻正忙着，回复偏简短、略显忙碌。' },
    { role: 'user', content: '在忙吗？' },
  ];
  let phoneReply = '';
  for await (const chunk of gateway.streamChat(phoneMessages)) phoneReply += chunk;
  assert.ok(phoneReply.endsWith('晚点回你。'));
  assert.ok(phoneReply.length <= 20);

  const extractMessages = buildExtractionMessages({
    userText: '别急，方案明天我陪你一起看',
    assistantText: '谢谢。',
    characterName: '林夏',
    contextSummary: '世界：潮汐湾',
  });
  const extraction = await gateway.extract(extractMessages);
  assert.equal(extraction.elapsed_minutes, 5);
  assert.ok(extraction.events.some((e) => e.type === 'emotional_support'));
  assert.ok(extraction.memory_candidate?.summary.includes('玩家说'));
  // 普通对话的 complete 也能工作
  assert.ok((await gateway.complete(faceMessages)).length > 0);
});

interface FakeRequest {
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startFakeOpenAi(): Promise<{ baseUrl: string; requests: FakeRequest[]; close: () => Promise<void> }> {
  const requests: FakeRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', async () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // ignore
      }
      requests.push({ url: req.url ?? '', authorization: req.headers.authorization, body });
      const model = String(body.model ?? '');
      const setJson = (payload: unknown): void => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(payload));
      };

      if (model === 'fail-model') {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      if (model === 'extract-model') {
        setJson({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_ooc: false,
                  elapsed_minutes: 12,
                  events: [{ type: 'emotional_support', importance: 1.5, confidence: 0.9, evidence_quote: '别急' }],
                  memory_candidate: { summary: '约定明天一起看方案', tags: ['约定'], emotional_weight: 3 },
                  promise_updates: [{ action: 'create', content: '一起看方案', target_day_offset: 1, target_time_minutes: 900 }],
                }),
              },
            },
          ],
        });
        return;
      }
      if (model === 'extract-bad-model') {
        setJson({ choices: [{ message: { content: '这不是 JSON，只是一段闲聊。' } }] });
        return;
      }
      if (model === 'nonstream-model') {
        setJson({ choices: [{ message: { content: '整体回复' } }] });
        return;
      }

      // 默认：模拟 SSE 流式响应，故意拆成多个网络分片
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`);
      await delay(5);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {} }] })}\n\n`);
      await delay(5);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function collect(messages: ChatMessage[], gateway: OpenAiCompatibleGateway, options?: LlmRequestOptions): Promise<string> {
  return (async () => {
    let text = '';
    for await (const chunk of gateway.streamChat(messages, options)) text += chunk;
    return text;
  })();
}

test('OpenAiCompatibleGateway：SSE 流式、非流式、JSON 抽取与失败降级', async () => {
  const fake = await startFakeOpenAi();
  try {
    const messages: ChatMessage[] = [
      { role: 'system', content: '你是「林夏」' },
      { role: 'user', content: '你好' },
    ];
    const gateway = new OpenAiCompatibleGateway({
      base_url: fake.baseUrl,
      api_key: 'sk-test',
      model: 'test-model',
      extraction_model: 'extract-model',
      timeout_ms: 5000,
      extraction_timeout_ms: 5000,
    });
    assert.equal(await collect(messages, gateway), '你好');
    const streamReq = fake.requests[0];
    assert.equal(streamReq.url, '/v1/chat/completions');
    assert.equal(streamReq.authorization, 'Bearer sk-test');
    assert.equal(streamReq.body.model, 'test-model');
    assert.equal(streamReq.body.stream, true);
    assert.equal(Array.isArray(streamReq.body.messages), true);

    // 抽取
    const extraction = await gateway.extract([
      { role: 'system', content: '你是 RP 游戏的后置抽取器。' },
      { role: 'user', content: '玩家：别急' },
    ]);
    assert.equal(extraction.elapsed_minutes, 12);
    assert.equal(extraction.events[0].type, 'emotional_support');
    assert.equal(extraction.memory_candidate?.summary, '约定明天一起看方案');
    assert.equal(extraction.promise_updates?.[0].target_day_offset, 1);
    const extractReq = fake.requests[fake.requests.length - 1];
    assert.equal(extractReq.body.model, 'extract-model');
    assert.equal(extractReq.body.stream, false);
    assert.equal(extractReq.body.temperature, 0);

    // 非流式 complete
    const plainGateway = new OpenAiCompatibleGateway({ base_url: fake.baseUrl, model: 'nonstream-model' });
    assert.equal(await plainGateway.complete(messages), '整体回复');
    // 服务端忽略 stream 字段（返回 JSON）时，streamChat 自动降级为一次性输出
    assert.equal(await collect(messages, plainGateway), '整体回复');
    // 未配置 api_key 时不应发送 Authorization 头
    assert.equal(fake.requests[fake.requests.length - 1].authorization, undefined);

    // 抽取 JSON 无法解析 → 降级为空抽取，不抛异常
    const badExtractGateway = new OpenAiCompatibleGateway({
      base_url: fake.baseUrl,
      model: 'test-model',
      extraction_model: 'extract-bad-model',
    });
    const fallback = await badExtractGateway.extract(messages);
    assert.equal(fallback.elapsed_minutes, 0);
    assert.equal(fallback.events.length, 0);
    assert.equal(fallback.is_ooc, false);

    // HTTP 错误 → 流式抛错、extract 降级
    const failing = new OpenAiCompatibleGateway({ base_url: fake.baseUrl, model: 'fail-model', timeout_ms: 5000 });
    await assert.rejects(() => collect(messages, failing), /HTTP 500/);
    const failedExtraction = await failing.extract(messages);
    assert.deepEqual(failedExtraction.events, []);
    // complete 也会抛错
    await assert.rejects(() => failing.complete(messages), /HTTP 500/);
  } finally {
    await fake.close();
  }
});

test('OpenAiCompatibleGateway：外部 AbortSignal 能中断请求', async () => {
  const fake = await startFakeOpenAi();
  try {
    const gateway = new OpenAiCompatibleGateway({ base_url: fake.baseUrl, model: 'test-model', timeout_ms: 5000 });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      async () => {
        for await (const _chunk of gateway.streamChat([{ role: 'user', content: 'hi' }], { signal: controller.signal })) {
          // 不应到达
        }
      },
      /abort|aborted|取消/i,
    );
  } finally {
    await fake.close();
  }
});
